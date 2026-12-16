import type { QuaverClient } from '#src/lib/QuaverClient';
import {
    MessageOptionsBuilderType,
    ReplyHandler,
} from '#src/lib/ReplyHandler';
import { data } from '#src/lib/data';
import { QuaverGuild } from '#src/lib/guild';
import type { AllInteractions, QuaverInteraction } from '#src/lib/interactions';
import { getLocaleString } from '#src/lib/locales';
import { logger } from '#src/lib/logger';
import { confirmationTimeout, searchState } from '#src/lib/state';
import { settings } from '#src/lib/util/settings';
import {
    type Guild,
    GuildMember,
    InteractionCallbackResponse,
    InteractionResponse,
    Message,
    type Snowflake,
} from 'discord.js';
import { timingSafeEqual } from 'node:crypto';
import type { Namespace, Server, Socket } from 'socket.io';
import { canBotConnectToChannel } from './permissions';
import {
    deserializeMessagePayload,
    serializeInteraction,
} from './serialization';
import type {
    DataProxyRequest,
    DataProxyResponse,
    DispatchAck,
    InstanceGuildUpdate,
    InstanceRegistration,
    InstanceRegistrationAck,
    InstanceStatusInfo,
    InstanceVoiceUpdate,
    InteractionActionRequest,
    InteractionActionResponse,
    InteractionCompletePayload,
    PermissionCheckRequest,
    PermissionCheckResponse,
    RoutingDecision,
    SmartQueueSyncPayload,
    WebAllocationCheckRequest,
    WebAllocationCheckResponse,
    WebGuildInstanceSummary,
    WebGuildSummaryEntry,
    WebGuildSummaryRequest,
    WebGuildSummaryResponse,
    WebInstancesResponse,
    WebPlaybackEventPayload,
    WebPlayerRequest,
    WebPlayerResponse,
    WebUpdateRequest,
    WebUpdateResponse,
} from './types';
import {
    getGuildWebRoom,
    getLocalGuildPlaybackSummary,
    getPlayerWebRoom,
    isGuildWideWebEvent,
    isSummaryChangingWebEvent,
    shouldSecondaryForwardWebEvent,
} from './webHelpers';

export interface MultiInstanceServiceConfig {
    id: string;
    secret: string;
    namespace: string;
    requestTimeoutMs: number;
}

interface RegisteredInstance {
    instanceId: string;
    botUserId: Snowflake;
    botTag: string;
    socket: Socket;
    guildIds: Set<Snowflake>;
    voiceChannels: Map<Snowflake, Snowflake>;
}

interface PendingAllocation {
    instanceId: string;
    guildId: Snowflake;
    voiceChannelId: Snowflake;
    ownerInteractionId: Snowflake;
    expiresAt: number;
}

interface ActiveInteractionEntry {
    interaction: QuaverInteraction<AllInteractions>;
    instanceId: string;
    messages: Map<Snowflake, Message>;
    expiresAt: number;
}

interface MessageOwnerEntry {
    instanceId: string;
    expiresAt: number;
}

const LOCAL_ONLY_COMMANDS = new Set(['ping', 'info', 'settings', 'autoplay']);
const LOCAL_ONLY_COMPONENTS = new Set(['settings', 'lyrics']);
const LOCAL_ONLY_AUTOCOMPLETES = new Set(['play', 'search']);
const SESSION_CREATING_COMMANDS = new Set(['play', 'importqueue', 'search']);

const INTERACTION_TTL_MS = 15 * 60 * 1000;
const MESSAGE_OWNER_TTL_MS = 60 * 60 * 1000;
const ALLOCATION_TTL_MS = 30 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

function timingSafeSecretEquals(provided: unknown, expected: string): boolean {
    if (typeof provided !== 'string' || !expected) return false;
    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedBuf);
}

function extractMessageFromResult(result: unknown): Message | null {
    if (result instanceof InteractionCallbackResponse) {
        return result.resource?.message ?? null;
    }
    if (result instanceof Message) {
        return result;
    }
    if (result instanceof InteractionResponse) {
        return null;
    }
    return null;
}

export class MultiInstanceService {
    private readonly io: Server;
    private readonly client: QuaverClient;
    private readonly config: MultiInstanceServiceConfig;
    private readonly namespace: Namespace;
    private readonly instances = new Map<string, RegisteredInstance>();
    private readonly pendingAllocations = new Map<string, PendingAllocation>();
    private readonly activeInteractions = new Map<
        Snowflake,
        ActiveInteractionEntry
    >();
    private readonly messageOwners = new Map<Snowflake, MessageOwnerEntry>();
    private readonly instancesBroadcastTimers = new Map<
        Snowflake,
        NodeJS.Timeout
    >();
    private readonly instancesBroadcastGen = new Map<Snowflake, number>();
    private readonly cleanupTimer: NodeJS.Timeout;

    constructor(
        io: Server,
        client: QuaverClient,
        config?: Partial<MultiInstanceServiceConfig>,
    ) {
        this.io = io;
        this.client = client;
        const mi = settings.multiInstance;
        this.config = {
            id: config?.id ?? mi?.id ?? 'main',
            secret: config?.secret ?? mi?.secret ?? '',
            namespace: config?.namespace ?? mi?.namespace ?? '/multi-instance',
            requestTimeoutMs:
                config?.requestTimeoutMs ?? mi?.requestTimeoutMs ?? 15000,
        };
        this.namespace = this.io.of(this.config.namespace);
        this.setupNamespace();
        this.cleanupTimer = setInterval((): void => {
            this.pruneExpiredEntries();
        }, CLEANUP_INTERVAL_MS);
        this.cleanupTimer.unref?.();
    }

    private setupNamespace(): void {
        this.namespace.use((socket, next): void => {
            const auth = socket.handshake.auth as { secret?: unknown } | undefined;
            if (!timingSafeSecretEquals(auth?.secret, this.config.secret)) {
                logger.warn({
                    message: `Rejected unauthorized multi-instance connection from ${socket.handshake.address}`,
                    label: 'MultiInstance',
                });
                next(new Error('Unauthorized'));
                return;
            }
            next();
        });

        this.namespace.on('connection', (socket): void => {
            this.attachSocketListeners(socket);
        });
    }

    private attachSocketListeners(socket: Socket): void {
        let registeredId: string | null = null;

        socket.on(
            'instance:register',
            (
                payload: InstanceRegistration,
                ack?: (res: InstanceRegistrationAck) => void,
            ): void => {
                const res = this.handleRegister(socket, payload);
                if (res.ok) registeredId = payload.instanceId;
                ack?.(res);
            },
        );

        socket.on('instance:voiceUpdate', (payload: InstanceVoiceUpdate): void => {
            if (!registeredId) return;
            this.handleVoiceUpdate(registeredId, payload);
        });

        socket.on('instance:guildUpdate', (payload: InstanceGuildUpdate): void => {
            if (!registeredId) return;
            this.handleGuildUpdate(registeredId, payload);
        });

        socket.on(
            'interaction:action',
            async (
                req: InteractionActionRequest,
                ack?: (res: InteractionActionResponse) => void,
            ): Promise<void> => {
                const res = await this.handleInteractionAction(
                    registeredId,
                    req,
                );
                ack?.(res);
            },
        );

        socket.on(
            'interaction:complete',
            (payload: InteractionCompletePayload): void => {
                if (!registeredId) return;
                this.handleInteractionComplete(registeredId, payload);
            },
        );

        socket.on(
            'data:request',
            async (
                req: DataProxyRequest,
                ack?: (res: DataProxyResponse) => void,
            ): Promise<void> => {
                const res = await this.handleDataRequest(req);
                ack?.(res);
            },
        );

        socket.on(
            'web:playbackEvent',
            (payload: WebPlaybackEventPayload): void => {
                if (!registeredId) return;
                this.handleWebPlaybackEvent(registeredId, payload);
            },
        );

        socket.on(
            'web:checkAllocation',
            (
                req: WebAllocationCheckRequest,
                ack?: (res: WebAllocationCheckResponse) => void,
            ): void => {
                if (!registeredId) {
                    ack?.({ held: false });
                    return;
                }
                ack?.({
                    held: this.isAllocationHeld(
                        registeredId,
                        req.guildId,
                        req.allocationId,
                    ),
                });
            },
        );

        socket.on('disconnect', (): void => {
            if (!registeredId) return;
            const current = this.instances.get(registeredId);
            if (current && current.socket.id === socket.id) {
                const affectedGuilds = [...current.guildIds];
                this.instances.delete(registeredId);
                this.clearAllocationsForInstance(registeredId);
                this.scheduleInstancesBroadcastForGuilds(affectedGuilds);
                logger.warn({
                    message: `Secondary instance '${registeredId}' (${current.botTag}) disconnected.`,
                    label: 'MultiInstance',
                });
            }
        });
    }

    private handleRegister(
        socket: Socket,
        payload: InstanceRegistration,
    ): InstanceRegistrationAck {
        if (!payload?.instanceId || !payload.botUserId) {
            return { ok: false, error: 'Missing instanceId or botUserId' };
        }
        if (payload.instanceId === this.config.id) {
            return {
                ok: false,
                error: `Instance ID '${payload.instanceId}' conflicts with main instance`,
            };
        }
        const existing = this.instances.get(payload.instanceId);
        if (existing && existing.socket.id !== socket.id) {
            existing.socket.disconnect(true);
        }
        const voiceChannels = new Map<Snowflake, Snowflake>(
            Object.entries(payload.voiceChannels ?? {}),
        );
        this.instances.set(payload.instanceId, {
            instanceId: payload.instanceId,
            botUserId: payload.botUserId,
            botTag: payload.botTag,
            socket,
            guildIds: new Set(payload.guildIds ?? []),
            voiceChannels,
        });
        this.scheduleInstancesBroadcastForGuilds(payload.guildIds ?? []);
        logger.info({
            message: `Registered secondary instance '${payload.instanceId}' (${payload.botTag}, ${payload.guildIds.length} guild(s)).`,
            label: 'MultiInstance',
        });
        return { ok: true };
    }

    private handleVoiceUpdate(
        instanceId: string,
        payload: InstanceVoiceUpdate,
    ): void {
        const entry = this.instances.get(instanceId);
        if (!entry) return;
        if (payload.channelId) {
            entry.voiceChannels.set(payload.guildId, payload.channelId);
        } else {
            entry.voiceChannels.delete(payload.guildId);
        }
        this.releaseAllocation(instanceId, payload.guildId);
        this.scheduleInstancesBroadcast(payload.guildId);
    }

    private handleGuildUpdate(
        instanceId: string,
        payload: InstanceGuildUpdate,
    ): void {
        const entry = this.instances.get(instanceId);
        if (!entry) return;
        if (payload.joined) {
            entry.guildIds.add(payload.guildId);
        } else {
            entry.guildIds.delete(payload.guildId);
            entry.voiceChannels.delete(payload.guildId);
            this.releaseAllocation(instanceId, payload.guildId);
        }
        this.scheduleInstancesBroadcast(payload.guildId);
    }

    private handleInteractionComplete(
        instanceId: string,
        payload: InteractionCompletePayload,
    ): void {
        if (payload.guildId) {
            this.releaseAllocationForInteraction(
                instanceId,
                payload.guildId,
                payload.interactionId,
            );
        }
        if (!payload.ok) {
            logger.error({
                message: `Secondary '${instanceId}' failed while executing interaction ${payload.interactionId}: ${payload.error ?? 'Unknown error'}`,
                label: 'MultiInstance',
            });
            void this.sendFailedInteractionFallback(payload.interactionId);
        }
    }

    private async sendFailedInteractionFallback(
        interactionId: Snowflake,
    ): Promise<void> {
        const entry = this.activeInteractions.get(interactionId);
        if (!entry) return;
        const interaction = entry.interaction;
        if (interaction.isAutocomplete()) return;
        const status = interaction as unknown as {
            replied?: boolean;
        };
        if (status.replied) return;
        try {
            const guild = interaction.guild
                ? await QuaverGuild.wrap(interaction.guild)
                : null;
            const message = guild
                ? guild.locale('DISCORD.GENERIC_ERROR')
                : getLocaleString(
                      settings.defaultLocaleCode,
                      'DISCORD.GENERIC_ERROR',
                  );
            const replyHandler =
                interaction.replyHandler ?? new ReplyHandler(interaction);
            await replyHandler.reply(message, {
                type: MessageOptionsBuilderType.Error,
            });
        } catch (error) {
            logger.warn({
                message: `Failed sending fallback error reply for interaction ${interactionId}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'MultiInstance',
            });
        }
    }

    private async handleDataRequest(
        req: DataProxyRequest,
    ): Promise<DataProxyResponse> {
        try {
            if (req.op === 'get') {
                const value = await data.guild.get(req.key, req.item);
                return { ok: true, value };
            }
            if (req.op === 'set' && req.value !== undefined) {
                const value = await data.guild.set(req.key, req.item, req.value);
                return { ok: true, value };
            }
            if (req.op === 'unset') {
                const value = await data.guild.unset(req.key, req.item);
                return { ok: true, value };
            }
            return { ok: false, error: 'Invalid data proxy operation' };
        } catch (error) {
            return {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    private trackResponseMessage(
        entry: ActiveInteractionEntry,
        result: unknown,
        hasComponents: boolean,
    ): Message | null {
        const msg = extractMessageFromResult(result);
        if (msg?.id) {
            entry.messages.set(msg.id, msg);
            this.recordMessageOwner(msg.id, entry.instanceId);
            return msg;
        }
        if (result instanceof InteractionResponse && hasComponents) {
            void result
                .fetch()
                .then((fetched): void => {
                    if (fetched?.id) {
                        entry.messages.set(fetched.id, fetched);
                        this.recordMessageOwner(fetched.id, entry.instanceId);
                    }
                })
                .catch((): void => undefined);
        }
        return null;
    }

    private async handleInteractionAction(
        instanceId: string | null,
        req: InteractionActionRequest,
    ): Promise<InteractionActionResponse> {
        const entry = this.activeInteractions.get(req.interactionId);
        if (!entry) {
            return { ok: false, error: 'Interaction not found or expired' };
        }
        if (instanceId && entry.instanceId !== instanceId) {
            return { ok: false, error: 'Instance does not own this interaction' };
        }
        try {
            const result = await this.invokeInteractionAction(entry, req);
            const hasComponents = Boolean(req.payload?.components?.length);
            const msg = this.trackResponseMessage(entry, result, hasComponents);
            const inter = entry.interaction as unknown as {
                replied?: boolean;
                deferred?: boolean;
            };
            return {
                ok: true,
                replied: Boolean(inter.replied),
                deferred: Boolean(inter.deferred),
                messageId: msg?.id,
                channelId: msg?.channelId ?? entry.interaction.channelId ?? undefined,
                guildId: msg?.guildId ?? entry.interaction.guildId,
            };
        } catch (error) {
            return {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    private async invokeInteractionAction(
        entry: ActiveInteractionEntry,
        req: InteractionActionRequest,
    ): Promise<unknown> {
        const interaction = entry.interaction as unknown as Record<
            string,
            (...args: unknown[]) => Promise<unknown>
        >;
        if (req.action === 'editMessage') {
            return this.invokeEditMessage(entry, req);
        }
        if (req.action === 'showModal') {
            return interaction.showModal(req.modal);
        }
        if (req.action === 'respond') {
            return interaction.respond(req.choices ?? []);
        }
        if (req.action === 'deleteReply' || req.action === 'fetchReply') {
            return interaction[req.action]();
        }
        const deserialized = deserializeMessagePayload(req.payload);
        return interaction[req.action](deserialized);
    }

    private async invokeEditMessage(
        entry: ActiveInteractionEntry,
        req: InteractionActionRequest,
    ): Promise<unknown> {
        const deserialized = deserializeMessagePayload(req.payload);
        const msg = req.messageId ? entry.messages.get(req.messageId) : undefined;
        if (msg && typeof msg.edit === 'function') {
            return msg.edit(deserialized);
        }
        const interaction = entry.interaction as unknown as {
            editReply?: (opts: Record<string, unknown>) => Promise<unknown>;
        };
        if (typeof interaction.editReply === 'function') {
            return interaction.editReply(deserialized);
        }
        throw new Error('Target message cannot be edited');
    }

    private getMainVoiceChannelId(guildId: Snowflake): Snowflake | null {
        const player = this.client.music?.players.cache.get(guildId);
        if (player?.voice.channelId) return player.voice.channelId;
        const guild = this.client.guilds.cache.get(guildId);
        return guild?.members.me?.voice.channelId ?? null;
    }

    private isMainOccupiedInGuild(guildId: Snowflake): boolean {
        if (this.client.music?.players.cache.has(guildId)) return true;
        if (this.getMainVoiceChannelId(guildId)) return true;
        return this.hasPendingAllocationForInstance(this.config.id, guildId);
    }

    private hasPendingAllocationForInstance(
        instanceId: string,
        guildId: Snowflake,
    ): boolean {
        const now = Date.now();
        for (const [key, alloc] of this.pendingAllocations) {
            if (alloc.expiresAt <= now) {
                this.pendingAllocations.delete(key);
                continue;
            }
            if (alloc.instanceId === instanceId && alloc.guildId === guildId) {
                return true;
            }
        }
        return false;
    }

    private isSecondaryCandidateFree(
        instanceId: string,
        guildId: Snowflake,
    ): boolean {
        const current = this.instances.get(instanceId);
        if (!current) return false;
        return (
            current.guildIds.has(guildId) &&
            !current.voiceChannels.has(guildId) &&
            !this.hasPendingAllocationForInstance(instanceId, guildId)
        );
    }

    private findInstanceInVoiceChannel(
        guildId: Snowflake,
        voiceChannelId: Snowflake,
    ): string | null {
        if (this.getMainVoiceChannelId(guildId) === voiceChannelId) {
            return this.config.id;
        }
        for (const entry of this.instances.values()) {
            if (entry.voiceChannels.get(guildId) === voiceChannelId) {
                return entry.instanceId;
            }
        }
        const now = Date.now();
        for (const [key, alloc] of this.pendingAllocations) {
            if (alloc.expiresAt <= now) {
                this.pendingAllocations.delete(key);
                continue;
            }
            if (
                alloc.guildId === guildId &&
                alloc.voiceChannelId === voiceChannelId
            ) {
                return alloc.instanceId;
            }
        }
        return null;
    }

    private async canInstanceConnect(
        entry: RegisteredInstance,
        guild: Guild,
        voiceChannelId: Snowflake,
        requireSendMessages = false,
    ): Promise<boolean> {
        const channel = guild.channels.cache.get(voiceChannelId);
        if (channel && guild.members.cache.has(entry.botUserId)) {
            return canBotConnectToChannel(
                channel,
                entry.botUserId,
                requireSendMessages,
            );
        }
        return this.requestPermissionCheck(entry.socket, {
            guildId: guild.id,
            channelId: voiceChannelId,
            requireSendMessages,
        });
    }

    private requestPermissionCheck(
        socket: Socket,
        req: PermissionCheckRequest,
    ): Promise<boolean> {
        return new Promise<boolean>((resolve): void => {
            const timeout = setTimeout((): void => resolve(false), 3000);
            socket.emit(
                'permissions:check',
                req,
                (res?: PermissionCheckResponse): void => {
                    clearTimeout(timeout);
                    resolve(Boolean(res?.canConnect));
                },
            );
        });
    }

    private async findFreeInstanceForVoiceChannel(
        guild: Guild,
        voiceChannelId: Snowflake,
        ownerInteractionId: Snowflake,
        requireSendMessages = false,
    ): Promise<string | null> {
        const channel = guild.channels.cache.get(voiceChannelId);
        const mainUserId = this.client.user?.id;
        if (
            mainUserId &&
            !this.isMainOccupiedInGuild(guild.id) &&
            canBotConnectToChannel(channel, mainUserId, requireSendMessages)
        ) {
            return this.config.id;
        }

        const candidates = [...this.instances.values()]
            .filter((entry): boolean =>
                this.isSecondaryCandidateFree(entry.instanceId, guild.id),
            )
            .sort((a, b): number => {
                const diff = a.voiceChannels.size - b.voiceChannels.size;
                return diff !== 0
                    ? diff
                    : a.instanceId.localeCompare(b.instanceId);
            });

        for (const candidate of candidates) {
            const canConnect = await this.canInstanceConnect(
                candidate,
                guild,
                voiceChannelId,
                requireSendMessages,
            );
            if (!canConnect) continue;
            const existingOwner = this.findInstanceInVoiceChannel(
                guild.id,
                voiceChannelId,
            );
            if (existingOwner) {
                return existingOwner;
            }
            if (!this.isSecondaryCandidateFree(candidate.instanceId, guild.id)) {
                continue;
            }
            this.reserveAllocation(
                candidate.instanceId,
                guild.id,
                voiceChannelId,
                ownerInteractionId,
            );
            return candidate.instanceId;
        }

        return null;
    }

    private reserveAllocation(
        instanceId: string,
        guildId: Snowflake,
        voiceChannelId: Snowflake,
        ownerInteractionId: Snowflake,
    ): void {
        this.pendingAllocations.set(`${instanceId}:${guildId}`, {
            instanceId,
            guildId,
            voiceChannelId,
            ownerInteractionId,
            expiresAt: Date.now() + ALLOCATION_TTL_MS,
        });
    }

    private releaseAllocation(instanceId: string, guildId: Snowflake): void {
        this.pendingAllocations.delete(`${instanceId}:${guildId}`);
    }

    private releaseAllocationForInteraction(
        instanceId: string,
        guildId: Snowflake,
        interactionId: Snowflake,
    ): void {
        const key = `${instanceId}:${guildId}`;
        const existing = this.pendingAllocations.get(key);
        if (existing && existing.ownerInteractionId === interactionId) {
            this.pendingAllocations.delete(key);
        }
    }

    private clearAllocationsForInstance(instanceId: string): void {
        for (const [key, alloc] of this.pendingAllocations) {
            if (alloc.instanceId === instanceId) {
                this.pendingAllocations.delete(key);
            }
        }
    }

    private isLocalOnlyInteraction(
        interaction: QuaverInteraction<AllInteractions>,
    ): boolean {
        if (interaction.isChatInputCommand()) {
            return LOCAL_ONLY_COMMANDS.has(interaction.commandName);
        }
        if (interaction.isAutocomplete()) {
            return LOCAL_ONLY_AUTOCOMPLETES.has(interaction.commandName);
        }
        const prefix = interaction.customId.split(':')[0];
        return LOCAL_ONLY_COMPONENTS.has(prefix);
    }

    private isSessionCreatingInteraction(
        interaction: QuaverInteraction<AllInteractions>,
    ): boolean {
        if (interaction.isChatInputCommand()) {
            return SESSION_CREATING_COMMANDS.has(interaction.commandName);
        }
        if (interaction.isButton()) {
            return interaction.customId.startsWith('search:add');
        }
        return false;
    }

    private getMessageOwner(messageId: Snowflake): string | null {
        const entry = this.messageOwners.get(messageId);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
            this.messageOwners.delete(messageId);
            return null;
        }
        return entry.instanceId;
    }

    public recordMessageOwner(messageId: Snowflake, instanceId: string): void {
        this.messageOwners.set(messageId, {
            instanceId,
            expiresAt: Date.now() + MESSAGE_OWNER_TTL_MS,
        });
    }

    private resolveMessageBoundRoute(
        interaction: QuaverInteraction<AllInteractions>,
    ): RoutingDecision | null {
        const isFromMsg =
            interaction.isMessageComponent() ||
            (interaction.isModalSubmit() && interaction.isFromMessage());
        if (!isFromMsg || !interaction.message?.id) return null;

        const messageId = interaction.message.id;
        if (searchState[messageId] || confirmationTimeout[messageId]) {
            return { kind: 'local' };
        }
        const owner = this.getMessageOwner(messageId);
        if (!owner) return null;
        if (owner === this.config.id) return { kind: 'local' };
        if (this.instances.has(owner)) {
            return { kind: 'remote', instanceId: owner };
        }
        return null;
    }

    public async routeInteraction(
        interaction: QuaverInteraction<AllInteractions>,
    ): Promise<RoutingDecision> {
        if (!interaction.guild || !interaction.guildId) {
            return { kind: 'local' };
        }
        if (this.isLocalOnlyInteraction(interaction)) {
            return { kind: 'local' };
        }

        const messageRoute = this.resolveMessageBoundRoute(interaction);
        if (messageRoute) return messageRoute;

        const userVoiceChannelId =
            interaction.member instanceof GuildMember
                ? interaction.member.voice.channelId
                : null;
        if (!userVoiceChannelId) {
            return { kind: 'local' };
        }

        const existingOwner = this.findInstanceInVoiceChannel(
            interaction.guildId,
            userVoiceChannelId,
        );
        if (existingOwner) {
            return existingOwner === this.config.id
                ? { kind: 'local' }
                : { kind: 'remote', instanceId: existingOwner };
        }

        if (!this.isSessionCreatingInteraction(interaction)) {
            return { kind: 'local' };
        }

        const freeInstance = await this.findFreeInstanceForVoiceChannel(
            interaction.guild,
            userVoiceChannelId,
            interaction.id,
        );
        if (!freeInstance) {
            return { kind: 'error', localeKey: 'CHECK.NO_FREE_INSTANCE' };
        }
        return freeInstance === this.config.id
            ? { kind: 'local' }
            : { kind: 'remote', instanceId: freeInstance };
    }

    public async dispatchInteraction(
        instanceId: string,
        interaction: QuaverInteraction<AllInteractions>,
    ): Promise<boolean> {
        const target = this.instances.get(instanceId);
        const serialized = target ? serializeInteraction(interaction) : null;
        if (!target || !serialized) {
            if (interaction.guildId) {
                this.releaseAllocationForInteraction(
                    instanceId,
                    interaction.guildId,
                    interaction.id,
                );
            }
            return false;
        }

        this.activeInteractions.set(interaction.id, {
            interaction,
            instanceId,
            messages: new Map(),
            expiresAt: Date.now() + INTERACTION_TTL_MS,
        });

        const ack = await new Promise<DispatchAck>((resolve): void => {
            const timer = setTimeout((): void => {
                resolve({
                    ok: false,
                    error: `Timed out waiting for secondary '${instanceId}' to accept interaction`,
                });
            }, this.config.requestTimeoutMs);

            target.socket.emit(
                'interaction:dispatch',
                serialized,
                (res?: DispatchAck): void => {
                    clearTimeout(timer);
                    resolve(res ?? { ok: true });
                },
            );
        });

        if (!ack.ok) {
            logger.error({
                message: `Secondary '${instanceId}' failed to accept interaction ${interaction.id}: ${ack.error ?? 'Unknown error'}`,
                label: 'MultiInstance',
            });
        }
        return ack.ok;
    }

    public getMainInstanceId(): string {
        return this.config.id;
    }

    public hasSecondaryInstance(instanceId: string): boolean {
        return this.instances.has(instanceId);
    }

    public hasSecondaryInstanceInGuild(
        instanceId: string,
        guildId: Snowflake,
    ): boolean {
        return Boolean(this.instances.get(instanceId)?.guildIds.has(guildId));
    }

    private hasWebListeners(guildId: Snowflake): boolean {
        if (!settings.features.web.enabled) return false;
        const room = this.io.sockets?.adapter?.rooms?.get(
            getGuildWebRoom(guildId),
        );
        return Boolean(room && room.size > 0);
    }

    public scheduleInstancesBroadcast(guildId: Snowflake): void {
        if (!this.hasWebListeners(guildId)) return;
        const gen = (this.instancesBroadcastGen.get(guildId) ?? 0) + 1;
        this.instancesBroadcastGen.set(guildId, gen);
        if (this.instancesBroadcastTimers.has(guildId)) return;
        const timer = setTimeout((): void => {
            this.instancesBroadcastTimers.delete(guildId);
            if (!this.hasWebListeners(guildId)) return;
            const dispatchGen = this.instancesBroadcastGen.get(guildId);
            void this.getGuildInstances(guildId)
                .then((info): void => {
                    if (
                        this.instancesBroadcastGen.get(guildId) !== dispatchGen
                    ) {
                        return;
                    }
                    this.io
                        .to(getGuildWebRoom(guildId))
                        .emit('instancesUpdate', info.instances);
                })
                .catch((): void => undefined);
        }, 150);
        timer.unref?.();
        this.instancesBroadcastTimers.set(guildId, timer);
    }

    private scheduleInstancesBroadcastForGuilds(guildIds: Snowflake[]): void {
        for (const guildId of guildIds) {
            this.scheduleInstancesBroadcast(guildId);
        }
    }

    private handleWebPlaybackEvent(
        instanceId: string,
        payload: WebPlaybackEventPayload,
    ): void {
        if (!settings.features.web.enabled) return;
        if (!payload?.guildId || !payload.event) return;
        if (!shouldSecondaryForwardWebEvent(payload.event)) return;
        const room = isGuildWideWebEvent(payload.event)
            ? getGuildWebRoom(payload.guildId)
            : getPlayerWebRoom(payload.guildId, instanceId);
        this.io.to(room).emit(payload.event, ...(payload.args ?? []));
        if (isSummaryChangingWebEvent(payload.event)) {
            this.scheduleInstancesBroadcast(payload.guildId);
        }
    }

    private fetchSecondaryGuildSummaries(
        entry: RegisteredInstance,
        guildIds: Snowflake[],
    ): Promise<Record<Snowflake, WebGuildSummaryEntry>> {
        return new Promise<Record<Snowflake, WebGuildSummaryEntry>>(
            (resolve): void => {
                const timer = setTimeout((): void => resolve({}), 2500);
                const req: WebGuildSummaryRequest = { guildIds };
                entry.socket.emit(
                    'web:guildSummaries',
                    req,
                    (res?: WebGuildSummaryResponse): void => {
                        clearTimeout(timer);
                        resolve(res?.summaries ?? {});
                    },
                );
            },
        );
    }

    private buildMainGuildSummary(guildId: Snowflake): WebGuildInstanceSummary {
        const summary = getLocalGuildPlaybackSummary(this.client, guildId);
        return {
            instanceId: this.config.id,
            botUserId: this.client.user?.id ?? null,
            botTag: this.client.user?.tag ?? 'Main',
            role: 'main',
            ...summary,
        };
    }

    private buildSecondaryGuildSummary(
        entry: RegisteredInstance,
        guildId: Snowflake,
        remote?: WebGuildSummaryEntry,
    ): WebGuildInstanceSummary {
        const cachedChannelId = entry.voiceChannels.get(guildId) ?? null;
        const channelId = remote?.channelId ?? cachedChannelId;
        const guild = this.client.guilds.cache.get(guildId);
        const channelName =
            remote?.channelName ??
            (channelId
                ? (guild?.channels.cache.get(channelId)?.name ?? null)
                : null);
        return {
            instanceId: entry.instanceId,
            botUserId: entry.botUserId,
            botTag: entry.botTag,
            role: 'secondary',
            idle: remote ? remote.idle : channelId === null,
            track: remote ? remote.track : '',
            channelId,
            channelName,
            ...(remote ? {} : { unavailable: true }),
        };
    }

    public async getMultiGuildSummaries(
        guildIds: Snowflake[],
    ): Promise<Map<Snowflake, WebGuildInstanceSummary[]>> {
        const result = new Map<Snowflake, WebGuildInstanceSummary[]>();
        for (const guildId of guildIds) {
            result.set(guildId, [this.buildMainGuildSummary(guildId)]);
        }

        const secondaryFetches = [...this.instances.values()]
            .map((entry): { entry: RegisteredInstance; matched: Snowflake[] } => ({
                entry,
                matched: guildIds.filter((id): boolean =>
                    entry.guildIds.has(id),
                ),
            }))
            .filter((item): boolean => item.matched.length > 0);

        const resolved = await Promise.all(
            secondaryFetches.map(
                async (
                    item,
                ): Promise<{
                    entry: RegisteredInstance;
                    matched: Snowflake[];
                    summaries: Record<Snowflake, WebGuildSummaryEntry>;
                }> => ({
                    ...item,
                    summaries: await this.fetchSecondaryGuildSummaries(
                        item.entry,
                        item.matched,
                    ),
                }),
            ),
        );

        for (const { entry, matched, summaries } of resolved) {
            const current = this.instances.get(entry.instanceId);
            if (!current || current !== entry) continue;
            for (const guildId of matched) {
                if (!current.guildIds.has(guildId)) continue;
                result
                    .get(guildId)
                    ?.push(
                        this.buildSecondaryGuildSummary(
                            current,
                            guildId,
                            summaries[guildId],
                        ),
                    );
            }
        }
        return result;
    }

    private pickRecommendedInstanceId(
        guildId: Snowflake,
        instances: WebGuildInstanceSummary[],
        userId?: Snowflake,
    ): string {
        if (userId) {
            const userChannelId =
                this.client.guilds.cache
                    .get(guildId)
                    ?.voiceStates.cache.get(userId)?.channelId ?? null;
            if (userChannelId) {
                const inUserChannel = instances.find(
                    (inst): boolean => inst.channelId === userChannelId,
                );
                if (inUserChannel) return inUserChannel.instanceId;
            }
        }
        const playing = instances.find((inst): boolean => !inst.idle);
        if (playing) return playing.instanceId;
        const connected = instances.find(
            (inst): boolean => inst.channelId !== null,
        );
        if (connected) return connected.instanceId;
        return this.config.id;
    }

    public async getGuildInstances(
        guildId: Snowflake,
        userId?: Snowflake,
    ): Promise<WebInstancesResponse> {
        const map = await this.getMultiGuildSummaries([guildId]);
        const instances = map.get(guildId) ?? [
            this.buildMainGuildSummary(guildId),
        ];
        return {
            instances,
            recommendedInstanceId: this.pickRecommendedInstanceId(
                guildId,
                instances,
                userId,
            ),
        };
    }

    public requestSecondaryPlayer(
        instanceId: string,
        guildId: Snowflake,
    ): Promise<WebPlayerResponse> {
        const target = this.instances.get(instanceId);
        if (!target) {
            return Promise.resolve({
                ok: false,
                player: null,
                error: 'Instance not connected',
            });
        }
        return new Promise<WebPlayerResponse>((resolve): void => {
            const timer = setTimeout((): void => {
                resolve({
                    ok: false,
                    player: null,
                    error: 'Timed out fetching secondary player state',
                });
            }, 5000);
            const req: WebPlayerRequest = { guildId };
            target.socket.emit(
                'web:requestPlayer',
                req,
                (res?: WebPlayerResponse): void => {
                    clearTimeout(timer);
                    resolve(res ?? { ok: false, player: null });
                },
            );
        });
    }

    private isAllocationHeld(
        instanceId: string,
        guildId: Snowflake,
        allocationId: Snowflake,
    ): boolean {
        if (!allocationId) return false;
        const entry = this.pendingAllocations.get(`${instanceId}:${guildId}`);
        if (!entry) return false;
        if (entry.expiresAt <= Date.now()) {
            this.pendingAllocations.delete(`${instanceId}:${guildId}`);
            return false;
        }
        return entry.ownerInteractionId === allocationId;
    }

    public dispatchWebUpdate(
        instanceId: string,
        req: WebUpdateRequest,
    ): Promise<WebUpdateResponse> {
        const target = this.instances.get(instanceId);
        if (!target) {
            return Promise.resolve({ status: 'error-inactive-session' });
        }
        const payload: WebUpdateRequest = {
            ...req,
            timeoutMs: req.timeoutMs ?? this.config.requestTimeoutMs,
        };
        return new Promise<WebUpdateResponse>((resolve): void => {
            const timer = setTimeout((): void => {
                resolve({ status: 'error-generic' });
            }, this.config.requestTimeoutMs);
            target.socket.emit(
                'web:update',
                payload,
                (res?: WebUpdateResponse): void => {
                    clearTimeout(timer);
                    resolve(res ?? { status: 'error-generic' });
                },
            );
        });
    }

    private async tryPreferredWebInstance(
        guild: Guild,
        voiceChannelId: Snowflake,
        preferredInstanceId: string,
        allocationId: Snowflake,
    ): Promise<string | null> {
        if (preferredInstanceId === this.config.id) {
            const channel = guild.channels.cache.get(voiceChannelId);
            const mainUserId = this.client.user?.id;
            if (
                mainUserId &&
                !this.isMainOccupiedInGuild(guild.id) &&
                canBotConnectToChannel(channel, mainUserId, true)
            ) {
                return this.config.id;
            }
            return null;
        }
        const entry = this.instances.get(preferredInstanceId);
        if (!entry || !this.isSecondaryCandidateFree(preferredInstanceId, guild.id)) {
            return null;
        }
        const canConnect = await this.canInstanceConnect(
            entry,
            guild,
            voiceChannelId,
            true,
        );
        if (!canConnect) {
            return null;
        }
        const existingOwner = this.findInstanceInVoiceChannel(
            guild.id,
            voiceChannelId,
        );
        if (existingOwner) {
            return existingOwner;
        }
        if (!this.isSecondaryCandidateFree(preferredInstanceId, guild.id)) {
            return null;
        }
        this.reserveAllocation(
            preferredInstanceId,
            guild.id,
            voiceChannelId,
            allocationId,
        );
        return preferredInstanceId;
    }

    public async resolveWebAddInstance(
        guild: Guild,
        userVoiceChannelId: Snowflake,
        preferredInstanceId?: string,
    ): Promise<{ instanceId: string; allocationId: Snowflake } | null> {
        const existingOwner = this.findInstanceInVoiceChannel(
            guild.id,
            userVoiceChannelId,
        );
        if (existingOwner) {
            return { instanceId: existingOwner, allocationId: '' };
        }
        const allocationId = `web:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        if (preferredInstanceId) {
            const preferred = await this.tryPreferredWebInstance(
                guild,
                userVoiceChannelId,
                preferredInstanceId,
                allocationId,
            );
            if (preferred) {
                return {
                    instanceId: preferred,
                    allocationId: this.isAllocationHeld(
                        preferred,
                        guild.id,
                        allocationId,
                    )
                        ? allocationId
                        : '',
                };
            }
        }
        const free = await this.findFreeInstanceForVoiceChannel(
            guild,
            userVoiceChannelId,
            allocationId,
            true,
        );
        if (!free) return null;
        return {
            instanceId: free,
            allocationId: this.isAllocationHeld(free, guild.id, allocationId)
                ? allocationId
                : '',
        };
    }

    public releaseWebAllocation(
        instanceId: string,
        guildId: Snowflake,
        allocationId: Snowflake,
    ): void {
        if (!allocationId) return;
        this.releaseAllocationForInteraction(instanceId, guildId, allocationId);
    }

    public broadcastSmartQueueUpdate(
        guildId: Snowflake,
        enabled: boolean,
    ): void {
        const payload: SmartQueueSyncPayload = { guildId, enabled };
        for (const entry of this.instances.values()) {
            if (entry.guildIds.has(guildId)) {
                entry.socket.emit('settings:smartQueue', payload);
            }
        }
    }

    public getStatusSummary(): InstanceStatusInfo[] {
        const list: InstanceStatusInfo[] = [
            {
                instanceId: this.config.id,
                role: 'main',
                botUserId: this.client.user?.id ?? null,
                botTag: this.client.user?.tag ?? 'uninitialized',
                guildCount: this.client.guilds.cache.size,
                activeSessions: this.client.music?.players.cache.size ?? 0,
            },
        ];
        for (const entry of this.instances.values()) {
            list.push({
                instanceId: entry.instanceId,
                role: 'secondary',
                botUserId: entry.botUserId,
                botTag: entry.botTag,
                guildCount: entry.guildIds.size,
                activeSessions: entry.voiceChannels.size,
            });
        }
        return list;
    }

    private pruneExpiredEntries(): void {
        const now = Date.now();
        for (const [id, entry] of this.activeInteractions) {
            if (entry.expiresAt <= now) this.activeInteractions.delete(id);
        }
        for (const [id, entry] of this.messageOwners) {
            if (entry.expiresAt <= now) this.messageOwners.delete(id);
        }
        for (const [key, alloc] of this.pendingAllocations) {
            if (alloc.expiresAt <= now) this.pendingAllocations.delete(key);
        }
    }

    public destroy(): void {
        clearInterval(this.cleanupTimer);
        for (const timer of this.instancesBroadcastTimers.values()) {
            clearTimeout(timer);
        }
        this.instancesBroadcastTimers.clear();
        this.instancesBroadcastGen.clear();
        for (const entry of this.instances.values()) {
            entry.socket.disconnect(true);
        }
        this.instances.clear();
        this.pendingAllocations.clear();
        this.activeInteractions.clear();
        this.messageOwners.clear();
    }
}
