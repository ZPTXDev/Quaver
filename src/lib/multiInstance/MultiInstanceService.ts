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
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Namespace, Server, Socket } from 'socket.io';
import { canBotConnectToChannel } from './permissions';
import {
    deserializeMessagePayload,
    serializeInteraction,
} from './serialization';
import { withGuildStayLock } from './smartQueueLock';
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
    InteractionAllocationCheckRequest,
    InteractionAllocationCheckResponse,
    InteractionCancelPayload,
    InteractionCompletePayload,
    InteractionConfirmActiveRequest,
    InteractionConfirmActiveResponse,
    PermissionCheckRequest,
    PermissionCheckResponse,
    RoutingDecision,
    SmartQueueSyncPayload,
    StaySyncPayload,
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
    holders: Set<Snowflake>;
    committingHolders: Set<Snowflake>;
    expiresAt: number;
}

interface ActiveWebDispatch {
    aborted: boolean;
    markCommitting: () => void;
}

interface ActiveInteractionEntry {
    interaction: QuaverInteraction<AllInteractions>;
    instanceId: string;
    socketId: string;
    messages: Map<Snowflake, Message>;
    expiresAt: number;
}

interface MessageOwnerEntry {
    instanceId: string;
    socketId?: string;
    expiresAt: number;
}

const LOCAL_ONLY_COMMANDS = new Set(['ping', 'info', 'settings', 'autoplay']);
const LOCAL_ONLY_COMPONENTS = new Set(['settings', 'lyrics']);
const LOCAL_ONLY_AUTOCOMPLETES = new Set(['play', 'search']);
const SESSION_CREATING_COMMANDS = new Set(['play', 'importqueue', 'search']);

const INTERACTION_TTL_MS = 15 * 60 * 1000;
const MESSAGE_OWNER_TTL_MS = 60 * 60 * 1000;
const ALLOCATION_TTL_MS = 30 * 1000;
const WEB_COMMIT_GRACE_MS = 5_000;
const INTERACTION_PERMISSION_BUDGET_MS = 1_500;
const WEB_PERMISSION_BUDGET_MS = 2_500;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

const ALLOWED_DATA_READ_PREFIXES = ['settings.', 'features.', 'ads.'] as const;
const ALLOWED_DATA_WRITE_PREFIXES = ['settings.', 'ads.'] as const;
const FORBIDDEN_PATH_SEGMENTS = new Set([
    '__proto__',
    'constructor',
    'prototype',
]);

function timingSafeSecretEquals(provided: unknown, expected: string): boolean {
    if (typeof provided !== 'string' || !expected) return false;
    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedBuf);
}

function isAllowedDataItem(
    item: unknown,
    prefixes: readonly string[],
): item is string {
    if (typeof item !== 'string' || item.length === 0) return false;
    if (!prefixes.some((prefix): boolean => item.startsWith(prefix))) {
        return false;
    }
    const segments = item.split('.');
    return segments.every(
        (seg): boolean => seg.length > 0 && !FORBIDDEN_PATH_SEGMENTS.has(seg),
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
    private readonly coordinatorGeneration = randomUUID();
    private readonly instances = new Map<string, RegisteredInstance>();
    private readonly instanceBotBindings = new Map<string, Snowflake>();
    private readonly pendingAllocations = new Map<string, PendingAllocation>();
    private readonly activeWebDispatches = new Map<
        Snowflake,
        ActiveWebDispatch
    >();
    private readonly localActiveInteractions = new Set<Snowflake>();
    private readonly activeInteractions = new Map<
        Snowflake,
        ActiveInteractionEntry
    >();
    private readonly messageOwners = new Map<Snowflake, MessageOwnerEntry>();
    private readonly smartQueueVersions = new Map<Snowflake, number>();
    private readonly stayVersions = new Map<Snowflake, number>();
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

    private emitWithTimeoutAck<T>(
        socket: Socket,
        event: string,
        payload: unknown,
        timeoutMs: number,
        fallback: T,
    ): Promise<T> {
        return new Promise<T>((resolve): void => {
            socket.timeout(timeoutMs).emit(
                event,
                payload,
                (err: Error | null, res?: T): void => {
                    if (err) {
                        resolve(fallback);
                        return;
                    }
                    resolve(res ?? fallback);
                },
            );
        });
    }

    private isActiveSocketForInstance(
        instanceId: string | null,
        socket: Socket,
    ): instanceId is string {
        if (!instanceId) return false;
        const current = this.instances.get(instanceId);
        return Boolean(current && current.socket.id === socket.id);
    }

    /**
     * Verifies guild membership using the coordinator's own Discord cache/fetch
     * rather than trusting worker-supplied registration or guildUpdate payloads alone.
     */
    private async isBotVerifiedInGuild(
        entry: RegisteredInstance,
        guildId: Snowflake,
    ): Promise<boolean> {
        if (!entry.guildIds.has(guildId)) return false;
        const guild = this.client.guilds.cache.get(guildId);
        if (!guild) return false;
        const members = guild.members as
            | {
                  cache?: Map<Snowflake, { user?: { bot?: boolean } }>;
                  fetch?: (
                      id: Snowflake,
                  ) => Promise<{ user?: { bot?: boolean } } | null>;
              }
            | undefined;
        let member = members?.cache?.get(entry.botUserId) ?? null;
        if (!member && typeof members?.fetch === 'function') {
            member = await members
                .fetch(entry.botUserId)
                .catch((): null => null);
        }
        if (!member) return false;
        if (
            member.user &&
            typeof member.user.bot === 'boolean' &&
            !member.user.bot
        ) {
            return false;
        }
        return true;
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
                if (!isRecord(payload)) {
                    ack?.({ ok: false, error: 'Invalid registration payload' });
                    return;
                }
                if (registeredId && registeredId !== payload.instanceId) {
                    ack?.({
                        ok: false,
                        error: `Socket is already registered as '${registeredId}'`,
                    });
                    return;
                }
                const res = this.handleRegister(socket, payload);
                if (res.ok) registeredId = payload.instanceId;
                ack?.(res);
            },
        );

        socket.on('instance:voiceUpdate', (payload: InstanceVoiceUpdate): void => {
            if (!this.isActiveSocketForInstance(registeredId, socket)) return;
            if (
                !isRecord(payload) ||
                typeof payload.guildId !== 'string' ||
                (payload.channelId !== null &&
                    typeof payload.channelId !== 'string')
            ) {
                return;
            }
            this.handleVoiceUpdate(registeredId, payload);
        });

        socket.on('instance:guildUpdate', (payload: InstanceGuildUpdate): void => {
            if (!this.isActiveSocketForInstance(registeredId, socket)) return;
            if (
                !isRecord(payload) ||
                typeof payload.guildId !== 'string' ||
                typeof payload.joined !== 'boolean'
            ) {
                return;
            }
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
                    socket,
                    req,
                );
                ack?.(res);
            },
        );

        socket.on(
            'interaction:complete',
            (payload: InteractionCompletePayload): void => {
                if (!this.isActiveSocketForInstance(registeredId, socket)) return;
                if (
                    !isRecord(payload) ||
                    typeof payload.interactionId !== 'string' ||
                    typeof payload.ok !== 'boolean'
                ) {
                    return;
                }
                this.handleInteractionComplete(registeredId, socket, payload);
            },
        );

        socket.on(
            'interaction:checkAllocation',
            (
                req: InteractionAllocationCheckRequest,
                ack?: (res: InteractionAllocationCheckResponse) => void,
            ): void => {
                if (
                    !this.isActiveSocketForInstance(registeredId, socket) ||
                    !isRecord(req) ||
                    typeof req.guildId !== 'string' ||
                    typeof req.interactionId !== 'string' ||
                    typeof req.voiceChannelId !== 'string'
                ) {
                    ack?.({ allowed: false });
                    return;
                }
                ack?.({
                    allowed: this.isInteractionAllocationValid(
                        registeredId,
                        req.guildId,
                        req.interactionId,
                        req.voiceChannelId,
                        socket.id,
                    ),
                });
            },
        );

        socket.on(
            'interaction:confirmActive',
            (
                req: InteractionConfirmActiveRequest,
                ack?: (res: InteractionConfirmActiveResponse) => void,
            ): void => {
                if (
                    !this.isActiveSocketForInstance(registeredId, socket) ||
                    !isRecord(req) ||
                    typeof req.interactionId !== 'string'
                ) {
                    ack?.({ active: false });
                    return;
                }
                const entry = this.activeInteractions.get(req.interactionId);
                ack?.({
                    active: Boolean(
                        entry &&
                            entry.instanceId === registeredId &&
                            entry.socketId === socket.id &&
                            entry.expiresAt > Date.now(),
                    ),
                });
            },
        );

        socket.on(
            'data:request',
            async (
                req: DataProxyRequest,
                ack?: (res: DataProxyResponse) => void,
            ): Promise<void> => {
                const res = await this.handleDataRequest(
                    registeredId,
                    socket,
                    req,
                );
                ack?.(res);
            },
        );

        socket.on(
            'web:playbackEvent',
            (payload: WebPlaybackEventPayload): void => {
                if (!this.isActiveSocketForInstance(registeredId, socket)) return;
                if (
                    !isRecord(payload) ||
                    typeof payload.guildId !== 'string' ||
                    typeof payload.event !== 'string' ||
                    (payload.args !== undefined && !Array.isArray(payload.args))
                ) {
                    return;
                }
                void this.handleWebPlaybackEvent(registeredId, payload);
            },
        );

        socket.on(
            'web:checkAllocation',
            (
                req: WebAllocationCheckRequest,
                ack?: (res: WebAllocationCheckResponse) => void,
            ): void => {
                if (
                    !this.isActiveSocketForInstance(registeredId, socket) ||
                    !isRecord(req) ||
                    typeof req.guildId !== 'string' ||
                    (typeof req.allocationId !== 'string' &&
                        typeof req.dispatchId !== 'string')
                ) {
                    ack?.({ held: false });
                    return;
                }
                ack?.({
                    held: this.checkOrCommitWebAllocation(
                        registeredId,
                        req.guildId,
                        req.allocationId,
                        req.dispatchId,
                        Boolean(req.commit),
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
                this.revokeSocketOwnership(socket.id);
                this.scheduleInstancesBroadcastForGuilds(affectedGuilds);
                logger.warn({
                    message: `Secondary instance '${registeredId}' (${current.botTag}) disconnected.`,
                    label: 'MultiInstance',
                });
            }
        });
    }

    private revokeSocketOwnership(socketId: string): void {
        for (const [interactionId, entry] of this.activeInteractions) {
            if (entry.socketId === socketId) {
                this.activeInteractions.delete(interactionId);
            }
        }
        for (const [messageId, entry] of this.messageOwners) {
            if (entry.socketId === socketId) {
                this.messageOwners.delete(messageId);
            }
        }
    }

    private handleRegister(
        socket: Socket,
        payload: InstanceRegistration,
    ): InstanceRegistrationAck {
        if (
            typeof payload.instanceId !== 'string' ||
            !payload.instanceId ||
            typeof payload.botUserId !== 'string' ||
            !payload.botUserId
        ) {
            return { ok: false, error: 'Missing instanceId or botUserId' };
        }
        if (payload.instanceId === this.config.id) {
            return {
                ok: false,
                error: `Instance ID '${payload.instanceId}' conflicts with main instance`,
            };
        }
        const boundBotId = this.instanceBotBindings.get(payload.instanceId);
        if (boundBotId && boundBotId !== payload.botUserId) {
            return {
                ok: false,
                error: `Instance ID '${payload.instanceId}' is bound to a different bot user`,
            };
        }
        for (const inst of this.instances.values()) {
            if (
                inst.botUserId === payload.botUserId &&
                inst.instanceId !== payload.instanceId &&
                inst.socket.connected
            ) {
                return {
                    ok: false,
                    error: `Bot user '${payload.botUserId}' is already connected as '${inst.instanceId}'`,
                };
            }
        }
        const existing = this.instances.get(payload.instanceId);
        if (existing && existing.socket.id !== socket.id) {
            if (existing.socket.connected) {
                return {
                    ok: false,
                    error: `Instance ID '${payload.instanceId}' is already connected`,
                };
            }
        }
        const guildIds = Array.isArray(payload.guildIds)
            ? payload.guildIds.filter(
                  (id): id is Snowflake => typeof id === 'string',
              )
            : [];
        const voiceChannels = new Map<Snowflake, Snowflake>(
            isRecord(payload.voiceChannels)
                ? (Object.entries(payload.voiceChannels).filter(
                      (entry): entry is [Snowflake, Snowflake] =>
                          typeof entry[0] === 'string' &&
                          typeof entry[1] === 'string',
                  ) as Array<[Snowflake, Snowflake]>)
                : [],
        );
        this.instanceBotBindings.set(payload.instanceId, payload.botUserId);
        this.instances.set(payload.instanceId, {
            instanceId: payload.instanceId,
            botUserId: payload.botUserId,
            botTag: typeof payload.botTag === 'string' ? payload.botTag : '',
            socket,
            guildIds: new Set(guildIds),
            voiceChannels,
        });
        this.scheduleInstancesBroadcastForGuilds(guildIds);
        logger.info({
            message: `Registered secondary instance '${payload.instanceId}' (${payload.botTag}, ${guildIds.length} guild(s)).`,
            label: 'MultiInstance',
        });
        const smartQueueVersions: Record<Snowflake, number> = {};
        const stayVersions: Record<Snowflake, number> = {};
        for (const guildId of guildIds) {
            const sqVer = this.smartQueueVersions.get(guildId);
            if (sqVer !== undefined) {
                smartQueueVersions[guildId] = sqVer;
            }
            const stayVer = this.stayVersions.get(guildId);
            if (stayVer !== undefined) {
                stayVersions[guildId] = stayVer;
            }
        }
        return {
            ok: true,
            coordinatorGeneration: this.coordinatorGeneration,
            smartQueueVersions,
            stayVersions,
        };
    }

    private handleVoiceUpdate(
        instanceId: string,
        payload: InstanceVoiceUpdate,
    ): void {
        const entry = this.instances.get(instanceId);
        if (!entry) return;
        const alloc = this.pendingAllocations.get(
            `${instanceId}:${payload.guildId}`,
        );
        if (payload.channelId) {
            entry.voiceChannels.set(payload.guildId, payload.channelId);
            // Keep same-channel co-owned Web Add holders active so concurrent adds can commit
            if (!alloc || alloc.voiceChannelId !== payload.channelId) {
                this.releaseAllocation(instanceId, payload.guildId);
            }
        } else {
            entry.voiceChannels.delete(payload.guildId);
            this.releaseAllocation(instanceId, payload.guildId);
        }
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
        socket: Socket,
        payload: InteractionCompletePayload,
    ): void {
        const entry = this.activeInteractions.get(payload.interactionId);
        if (
            !entry ||
            entry.instanceId !== instanceId ||
            entry.socketId !== socket.id
        ) {
            return;
        }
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
            void this.sendFailedInteractionFallback(
                instanceId,
                socket.id,
                payload.interactionId,
            );
        }
    }

    private async sendFailedInteractionFallback(
        instanceId: string,
        socketId: string,
        interactionId: Snowflake,
    ): Promise<void> {
        const entry = this.activeInteractions.get(interactionId);
        if (
            !entry ||
            entry.instanceId !== instanceId ||
            entry.socketId !== socketId
        ) {
            return;
        }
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
        instanceId: string | null,
        socket: Socket,
        req: DataProxyRequest,
    ): Promise<DataProxyResponse> {
        if (!this.isActiveSocketForInstance(instanceId, socket)) {
            return { ok: false, error: 'Instance is not registered' };
        }
        if (
            !isRecord(req) ||
            typeof req.op !== 'string' ||
            typeof req.key !== 'string' ||
            typeof req.item !== 'string'
        ) {
            return { ok: false, error: 'Invalid data proxy request' };
        }
        const entry = this.instances.get(instanceId);
        if (!entry || !(await this.isBotVerifiedInGuild(entry, req.key))) {
            return {
                ok: false,
                error: 'Instance does not have verified access to requested guild',
            };
        }
        try {
            if (req.op === 'get') {
                if (!isAllowedDataItem(req.item, ALLOWED_DATA_READ_PREFIXES)) {
                    return { ok: false, error: 'Disallowed data proxy read path' };
                }
                const value = await data.guild.get(req.key, req.item);
                return { ok: true, value };
            }
            if (req.op === 'set' && req.value !== undefined) {
                if (!isAllowedDataItem(req.item, ALLOWED_DATA_WRITE_PREFIXES)) {
                    return { ok: false, error: 'Disallowed data proxy write path' };
                }
                const value = await data.guild.set(req.key, req.item, req.value);
                return { ok: true, value };
            }
            if (req.op === 'unset') {
                if (!isAllowedDataItem(req.item, ALLOWED_DATA_WRITE_PREFIXES)) {
                    return { ok: false, error: 'Disallowed data proxy write path' };
                }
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
            this.recordMessageOwner(msg.id, entry.instanceId, entry.socketId);
            return msg;
        }
        if (result instanceof InteractionResponse && hasComponents) {
            void result
                .fetch()
                .then((fetched): void => {
                    if (fetched?.id) {
                        entry.messages.set(fetched.id, fetched);
                        this.recordMessageOwner(
                            fetched.id,
                            entry.instanceId,
                            entry.socketId,
                        );
                    }
                })
                .catch((): void => undefined);
        }
        return null;
    }

    private async handleInteractionAction(
        instanceId: string | null,
        socket: Socket,
        req: InteractionActionRequest,
    ): Promise<InteractionActionResponse> {
        if (!this.isActiveSocketForInstance(instanceId, socket)) {
            return { ok: false, error: 'Instance is not registered' };
        }
        if (
            !isRecord(req) ||
            typeof req.interactionId !== 'string' ||
            typeof req.action !== 'string'
        ) {
            return { ok: false, error: 'Invalid interaction action request' };
        }
        const entry = this.activeInteractions.get(req.interactionId);
        if (!entry) {
            return { ok: false, error: 'Interaction not found or expired' };
        }
        if (entry.instanceId !== instanceId || entry.socketId !== socket.id) {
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

    private isAllocationActive(alloc: PendingAllocation, now: number): boolean {
        if (alloc.holders.size === 0) return false;
        if (alloc.committingHolders.size > 0) return true;
        if (alloc.expiresAt > now) return true;
        // Keep interaction-owned reservations valid while the owning interaction is still active
        for (const holder of alloc.holders) {
            if (this.localActiveInteractions.has(holder)) return true;
            const activeInter = this.activeInteractions.get(holder);
            if (activeInter && activeInter.expiresAt > now) return true;
        }
        return false;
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
            if (!this.isAllocationActive(alloc, now)) {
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

    private findConnectedInstanceInVoiceChannel(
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
        return null;
    }

    private findPendingAllocationForChannel(
        guildId: Snowflake,
        voiceChannelId: Snowflake,
    ): PendingAllocation | null {
        const now = Date.now();
        for (const [key, alloc] of this.pendingAllocations) {
            if (!this.isAllocationActive(alloc, now)) {
                this.pendingAllocations.delete(key);
                continue;
            }
            if (
                alloc.guildId === guildId &&
                alloc.voiceChannelId === voiceChannelId
            ) {
                return alloc;
            }
        }
        return null;
    }

    private async canInstanceConnect(
        entry: RegisteredInstance,
        guild: Guild,
        voiceChannelId: Snowflake,
        requireSendMessages = false,
        timeoutMs = INTERACTION_PERMISSION_BUDGET_MS,
    ): Promise<boolean> {
        const channel = guild.channels.cache.get(voiceChannelId);
        if (channel && guild.members.cache.has(entry.botUserId)) {
            return canBotConnectToChannel(
                channel,
                entry.botUserId,
                requireSendMessages,
            );
        }
        return this.requestPermissionCheck(
            entry.socket,
            {
                guildId: guild.id,
                channelId: voiceChannelId,
                requireSendMessages,
            },
            timeoutMs,
        );
    }

    private requestPermissionCheck(
        socket: Socket,
        req: PermissionCheckRequest,
        timeoutMs = INTERACTION_PERMISSION_BUDGET_MS,
    ): Promise<boolean> {
        return this.emitWithTimeoutAck<PermissionCheckResponse>(
            socket,
            'permissions:check',
            req,
            timeoutMs,
            { canConnect: false },
        ).then((res): boolean => Boolean(res?.canConnect));
    }

    private attachOrReturnChannelOwner(
        guildId: Snowflake,
        voiceChannelId: Snowflake,
        ownerId: Snowflake,
    ): { instanceId: string; reserved: boolean } | null {
        const connected = this.findConnectedInstanceInVoiceChannel(
            guildId,
            voiceChannelId,
        );
        if (connected) {
            return { instanceId: connected, reserved: false };
        }
        const pending = this.findPendingAllocationForChannel(
            guildId,
            voiceChannelId,
        );
        if (pending) {
            pending.holders.add(ownerId);
            pending.expiresAt = Math.max(
                pending.expiresAt,
                Date.now() + ALLOCATION_TTL_MS,
            );
            return { instanceId: pending.instanceId, reserved: true };
        }
        return null;
    }

    private async findFreeInstanceForVoiceChannel(
        guild: Guild,
        voiceChannelId: Snowflake,
        ownerId: Snowflake,
        requireSendMessages = false,
        permissionBudgetMs = INTERACTION_PERMISSION_BUDGET_MS,
    ): Promise<{ instanceId: string; reserved: boolean } | null> {
        const existing = this.attachOrReturnChannelOwner(
            guild.id,
            voiceChannelId,
            ownerId,
        );
        if (existing) return existing;

        const channel = guild.channels.cache.get(voiceChannelId);
        const mainUserId = this.client.user?.id;
        if (
            mainUserId &&
            !this.isMainOccupiedInGuild(guild.id) &&
            canBotConnectToChannel(channel, mainUserId, requireSendMessages)
        ) {
            this.reserveAllocation(
                this.config.id,
                guild.id,
                voiceChannelId,
                ownerId,
            );
            return { instanceId: this.config.id, reserved: true };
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

        if (candidates.length === 0) return null;

        // Evaluate all candidate permission checks in parallel under a single shared budget
        // so routing stays within Discord's 3-second initial response deadline.
        const checks = await Promise.all(
            candidates.map(
                async (
                    candidate,
                ): Promise<{
                    candidate: RegisteredInstance;
                    canConnect: boolean;
                }> => ({
                    candidate,
                    canConnect: await this.canInstanceConnect(
                        candidate,
                        guild,
                        voiceChannelId,
                        requireSendMessages,
                        permissionBudgetMs,
                    ),
                }),
            ),
        );

        const afterChecksOwner = this.attachOrReturnChannelOwner(
            guild.id,
            voiceChannelId,
            ownerId,
        );
        if (afterChecksOwner) return afterChecksOwner;

        for (const { candidate, canConnect } of checks) {
            if (!canConnect) continue;
            if (!this.isSecondaryCandidateFree(candidate.instanceId, guild.id)) {
                continue;
            }
            this.reserveAllocation(
                candidate.instanceId,
                guild.id,
                voiceChannelId,
                ownerId,
            );
            return { instanceId: candidate.instanceId, reserved: true };
        }

        return null;
    }

    private reserveAllocation(
        instanceId: string,
        guildId: Snowflake,
        voiceChannelId: Snowflake,
        ownerId: Snowflake,
    ): void {
        const key = `${instanceId}:${guildId}`;
        const existing = this.pendingAllocations.get(key);
        if (
            existing &&
            existing.voiceChannelId === voiceChannelId &&
            this.isAllocationActive(existing, Date.now())
        ) {
            existing.holders.add(ownerId);
            existing.expiresAt = Math.max(
                existing.expiresAt,
                Date.now() + ALLOCATION_TTL_MS,
            );
            return;
        }
        this.pendingAllocations.set(key, {
            instanceId,
            guildId,
            voiceChannelId,
            holders: new Set([ownerId]),
            committingHolders: new Set(),
            expiresAt: Date.now() + ALLOCATION_TTL_MS,
        });
    }

    private releaseAllocation(instanceId: string, guildId: Snowflake): void {
        this.pendingAllocations.delete(`${instanceId}:${guildId}`);
    }

    private releaseAllocationForInteraction(
        instanceId: string,
        guildId: Snowflake,
        holderId: Snowflake,
    ): void {
        const key = `${instanceId}:${guildId}`;
        const existing = this.pendingAllocations.get(key);
        if (!existing) return;
        existing.holders.delete(holderId);
        existing.committingHolders.delete(holderId);
        if (existing.holders.size === 0) {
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

    public releaseLocalAllocation(
        guildId: Snowflake,
        allocationId?: Snowflake,
    ): void {
        if (!allocationId) return;
        this.localActiveInteractions.delete(allocationId);
        this.releaseAllocationForInteraction(
            this.config.id,
            guildId,
            allocationId,
        );
    }

    public isInteractionAllocationValid(
        instanceId: string,
        guildId: Snowflake,
        interactionId: Snowflake,
        voiceChannelId: Snowflake,
        socketId?: string,
    ): boolean {
        if (instanceId !== this.config.id) {
            const active = this.activeInteractions.get(interactionId);
            if (
                !active ||
                active.instanceId !== instanceId ||
                (socketId && active.socketId !== socketId) ||
                active.expiresAt <= Date.now()
            ) {
                return false;
            }
        }
        if (
            this.findConnectedInstanceInVoiceChannel(guildId, voiceChannelId) ===
            instanceId
        ) {
            return true;
        }
        const key = `${instanceId}:${guildId}`;
        const alloc = this.pendingAllocations.get(key);
        if (!alloc) return false;
        if (!this.isAllocationActive(alloc, Date.now())) {
            this.pendingAllocations.delete(key);
            return false;
        }
        if (
            alloc.voiceChannelId !== voiceChannelId ||
            !alloc.holders.has(interactionId)
        ) {
            return false;
        }
        alloc.expiresAt = Math.max(
            alloc.expiresAt,
            Date.now() + ALLOCATION_TTL_MS,
        );
        return true;
    }

    public confirmLocalInteractionAllocation(
        guildId: Snowflake,
        interactionId: Snowflake,
        voiceChannelId: Snowflake,
    ): boolean {
        return this.isInteractionAllocationValid(
            this.config.id,
            guildId,
            interactionId,
            voiceChannelId,
        );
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

    private getMessageOwner(messageId: Snowflake): MessageOwnerEntry | null {
        const entry = this.messageOwners.get(messageId);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
            this.messageOwners.delete(messageId);
            return null;
        }
        return entry;
    }

    public recordMessageOwner(
        messageId: Snowflake,
        instanceId: string,
        socketId?: string,
    ): void {
        this.messageOwners.set(messageId, {
            instanceId,
            socketId,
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
        if (owner.instanceId === this.config.id) return { kind: 'local' };
        const inst = this.instances.get(owner.instanceId);
        if (inst && (!owner.socketId || inst.socket.id === owner.socketId)) {
            return { kind: 'remote', instanceId: owner.instanceId };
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

        const userVoiceChannelId =
            interaction.member instanceof GuildMember
                ? interaction.member.voice.channelId
                : null;

        const messageRoute = this.resolveMessageBoundRoute(interaction);
        if (messageRoute) {
            if (
                userVoiceChannelId &&
                interaction.isButton() &&
                interaction.customId.startsWith('search:add')
            ) {
                const targetId =
                    messageRoute.kind === 'local'
                        ? this.config.id
                        : messageRoute.instanceId;
                const alreadyInChannel =
                    this.findConnectedInstanceInVoiceChannel(
                        interaction.guildId,
                        userVoiceChannelId,
                    ) === targetId;
                if (!alreadyInChannel) {
                    const pendingForChannel =
                        this.findPendingAllocationForChannel(
                            interaction.guildId,
                            userVoiceChannelId,
                        );
                    const canReserve =
                        targetId === this.config.id
                            ? !this.isMainOccupiedInGuild(interaction.guildId) ||
                              pendingForChannel?.instanceId === this.config.id
                            : this.isSecondaryCandidateFree(
                                  targetId,
                                  interaction.guildId,
                              ) || pendingForChannel?.instanceId === targetId;
                    if (canReserve) {
                        this.reserveAllocation(
                            targetId,
                            interaction.guildId,
                            userVoiceChannelId,
                            interaction.id,
                        );
                        if (targetId === this.config.id) {
                            this.localActiveInteractions.add(interaction.id);
                            return { kind: 'local', allocationId: interaction.id };
                        }
                    }
                }
            }
            return messageRoute;
        }

        if (!userVoiceChannelId) {
            return { kind: 'local' };
        }

        const connectedOwner = this.findConnectedInstanceInVoiceChannel(
            interaction.guildId,
            userVoiceChannelId,
        );
        if (connectedOwner) {
            return connectedOwner === this.config.id
                ? { kind: 'local' }
                : { kind: 'remote', instanceId: connectedOwner };
        }

        const pendingAlloc = this.findPendingAllocationForChannel(
            interaction.guildId,
            userVoiceChannelId,
        );
        if (pendingAlloc) {
            if (this.isSessionCreatingInteraction(interaction)) {
                pendingAlloc.holders.add(interaction.id);
                pendingAlloc.expiresAt = Math.max(
                    pendingAlloc.expiresAt,
                    Date.now() + ALLOCATION_TTL_MS,
                );
                if (pendingAlloc.instanceId === this.config.id) {
                    this.localActiveInteractions.add(interaction.id);
                    return { kind: 'local', allocationId: interaction.id };
                }
                return { kind: 'remote', instanceId: pendingAlloc.instanceId };
            }
            return pendingAlloc.instanceId === this.config.id
                ? { kind: 'local' }
                : { kind: 'remote', instanceId: pendingAlloc.instanceId };
        }

        if (!this.isSessionCreatingInteraction(interaction)) {
            return { kind: 'local' };
        }

        const free = await this.findFreeInstanceForVoiceChannel(
            interaction.guild,
            userVoiceChannelId,
            interaction.id,
            false,
            INTERACTION_PERMISSION_BUDGET_MS,
        );
        if (!free) {
            return { kind: 'error', localeKey: 'CHECK.NO_FREE_INSTANCE' };
        }
        if (free.instanceId === this.config.id) {
            if (free.reserved) {
                this.localActiveInteractions.add(interaction.id);
                return { kind: 'local', allocationId: interaction.id };
            }
            return { kind: 'local' };
        }
        return { kind: 'remote', instanceId: free.instanceId };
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
            socketId: target.socket.id,
            messages: new Map(),
            expiresAt: Date.now() + INTERACTION_TTL_MS,
        });

        const ack = await this.emitWithTimeoutAck<DispatchAck>(
            target.socket,
            'interaction:dispatch',
            serialized,
            this.config.requestTimeoutMs,
            {
                ok: false,
                error: `Timed out waiting for secondary '${instanceId}' to accept interaction`,
            },
        );

        if (!ack.ok) {
            // Immediately retire the worker's reply authority and reservation so a late
            // worker execution cannot reply or mutate on behalf of this timed-out dispatch.
            this.activeInteractions.delete(interaction.id);
            if (interaction.guildId) {
                this.releaseAllocationForInteraction(
                    instanceId,
                    interaction.guildId,
                    interaction.id,
                );
            }
            const cancelPayload: InteractionCancelPayload = {
                interactionId: interaction.id,
            };
            target.socket.emit('interaction:cancel', cancelPayload);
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

    private async reconcileGuildStayFromSecondary(
        guildId: Snowflake,
        sourceInstanceId: string,
    ): Promise<void> {
        const version = (this.stayVersions.get(guildId) ?? 0) + 1;
        this.stayVersions.set(guildId, version);
        try {
            await withGuildStayLock(guildId, async (): Promise<void> => {
                if (this.stayVersions.get(guildId) !== version) return;
                const persistedEnabled = Boolean(
                    await data.guild.get<boolean>(
                        guildId,
                        'settings.stay.enabled',
                    ),
                );
                const stayChannelId = persistedEnabled
                    ? ((await data.guild.get<Snowflake>(
                          guildId,
                          'settings.stay.channel',
                      )) ?? null)
                    : null;
                const mainPlayer = this.client.music?.players.cache.get(guildId);
                const rawGuild = this.client.guilds.cache.get(guildId);
                const wrapped =
                    mainPlayer && rawGuild
                        ? await QuaverGuild.wrap(rawGuild)
                        : null;
                if (this.stayVersions.get(guildId) !== version) return;
                if (mainPlayer && wrapped) {
                    mainPlayer.reconcileStayTimeout(
                        wrapped,
                        persistedEnabled,
                        stayChannelId,
                    );
                }
                this.broadcastStayUpdate(
                    guildId,
                    persistedEnabled,
                    stayChannelId,
                    sourceInstanceId,
                    version,
                );
            });
        } catch (error) {
            logger.warn({
                message: `Failed reconciling guild Stay timers for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'MultiInstance',
            });
        }
    }

    private async handleWebPlaybackEvent(
        instanceId: string,
        payload: WebPlaybackEventPayload,
    ): Promise<void> {
        if (!settings.features.web.enabled) return;
        if (!payload?.guildId || !payload.event) return;
        if (!shouldSecondaryForwardWebEvent(payload.event)) return;
        const entry = this.instances.get(instanceId);
        if (!entry || !(await this.isBotVerifiedInGuild(entry, payload.guildId))) {
            return;
        }
        const room = isGuildWideWebEvent(payload.event)
            ? getGuildWebRoom(payload.guildId)
            : getPlayerWebRoom(payload.guildId, instanceId);
        this.io.to(room).emit(payload.event, ...(payload.args ?? []));
        if (payload.event === 'stayFeatureUpdate') {
            const firstArg = payload.args?.[0] as
                | { enabled?: boolean }
                | undefined;
            if (typeof firstArg?.enabled === 'boolean') {
                void this.reconcileGuildStayFromSecondary(
                    payload.guildId,
                    instanceId,
                );
            }
        }
        if (isSummaryChangingWebEvent(payload.event)) {
            this.scheduleInstancesBroadcast(payload.guildId);
        }
    }

    private fetchSecondaryGuildSummaries(
        entry: RegisteredInstance,
        guildIds: Snowflake[],
    ): Promise<Record<Snowflake, WebGuildSummaryEntry>> {
        const req: WebGuildSummaryRequest = { guildIds };
        return this.emitWithTimeoutAck<WebGuildSummaryResponse>(
            entry.socket,
            'web:guildSummaries',
            req,
            2500,
            { summaries: {} },
        ).then((res): Record<Snowflake, WebGuildSummaryEntry> => res?.summaries ?? {});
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
        const available = instances.filter(
            (inst): boolean => !inst.unavailable,
        );
        if (userId) {
            const userChannelId =
                this.client.guilds.cache
                    .get(guildId)
                    ?.voiceStates.cache.get(userId)?.channelId ?? null;
            if (userChannelId) {
                const inUserChannel = available.find(
                    (inst): boolean => inst.channelId === userChannelId,
                );
                if (inUserChannel) return inUserChannel.instanceId;
            }
        }
        const playing = available.find((inst): boolean => !inst.idle);
        if (playing) return playing.instanceId;
        const connected = available.find(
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
        const req: WebPlayerRequest = { guildId };
        return this.emitWithTimeoutAck<WebPlayerResponse>(
            target.socket,
            'web:requestPlayer',
            req,
            5000,
            {
                ok: false,
                player: null,
                error: 'Timed out fetching secondary player state',
            },
        );
    }

    private isAllocationHeld(
        instanceId: string,
        guildId: Snowflake,
        allocationId: Snowflake,
    ): boolean {
        if (!allocationId) return false;
        const key = `${instanceId}:${guildId}`;
        const entry = this.pendingAllocations.get(key);
        if (!entry) return false;
        if (!this.isAllocationActive(entry, Date.now())) {
            this.pendingAllocations.delete(key);
            return false;
        }
        return entry.holders.has(allocationId);
    }

    private checkOrCommitWebAllocation(
        instanceId: string,
        guildId: Snowflake,
        allocationId?: Snowflake,
        dispatchId?: Snowflake,
        commit = false,
    ): boolean {
        const dispatchKey = dispatchId ?? allocationId;
        const dispatch = dispatchKey
            ? this.activeWebDispatches.get(dispatchKey)
            : undefined;
        if (dispatch?.aborted) return false;
        if (allocationId) {
            if (!this.isAllocationHeld(instanceId, guildId, allocationId)) {
                return false;
            }
            if (commit) {
                const entry = this.pendingAllocations.get(
                    `${instanceId}:${guildId}`,
                );
                if (!entry) return false;
                entry.committingHolders.add(allocationId);
                entry.expiresAt = Math.max(
                    entry.expiresAt,
                    Date.now() + WEB_COMMIT_GRACE_MS,
                );
                dispatch?.markCommitting();
            }
            return true;
        }
        if (dispatchId && dispatch) {
            if (commit) {
                dispatch.markCommitting();
            }
            return true;
        }
        return false;
    }

    public confirmLocalWebAllocation(
        guildId: Snowflake,
        allocationId: Snowflake,
        commit = false,
    ): boolean {
        return this.checkOrCommitWebAllocation(
            this.config.id,
            guildId,
            allocationId,
            undefined,
            commit,
        );
    }

    public dispatchWebUpdate(
        instanceId: string,
        req: WebUpdateRequest,
    ): Promise<WebUpdateResponse> {
        const target = this.instances.get(instanceId);
        if (!target) {
            return Promise.resolve({ status: 'error-inactive-session' });
        }
        const timeoutMs = req.timeoutMs ?? this.config.requestTimeoutMs;
        const deadlineAt = Date.now() + timeoutMs;
        const dispatchId =
            req.dispatchId ??
            req.allocationId ??
            `web-disp:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        const payload: WebUpdateRequest = {
            ...req,
            dispatchId,
            timeoutMs,
            deadlineAt,
        };
        const allocationId = req.allocationId;
        return new Promise<WebUpdateResponse>((resolve): void => {
            let settled = false;
            let committing = false;
            let timer: NodeJS.Timeout;

            const cleanup = (): void => {
                clearTimeout(timer);
                this.activeWebDispatches.delete(dispatchId);
            };

            const finish = (res: WebUpdateResponse): void => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(res);
            };

            const onTimeout = (): void => {
                if (settled) return;
                if (committing) {
                    // Worker is actively committing; grant one bounded grace window
                    committing = false;
                    timer = setTimeout((): void => {
                        dispatch.aborted = true;
                        finish({ status: 'error-unknown-outcome' });
                    }, WEB_COMMIT_GRACE_MS);
                    return;
                }
                dispatch.aborted = true;
                if (allocationId) {
                    this.releaseAllocationForInteraction(
                        instanceId,
                        req.guildId,
                        allocationId,
                    );
                }
                finish({ status: 'error-generic' });
            };

            const dispatch: ActiveWebDispatch = {
                aborted: false,
                markCommitting: (): void => {
                    committing = true;
                },
            };
            this.activeWebDispatches.set(dispatchId, dispatch);

            timer = setTimeout(onTimeout, timeoutMs);

            target.socket
                .timeout(timeoutMs + WEB_COMMIT_GRACE_MS)
                .emit(
                    'web:update',
                    payload,
                    (err: Error | null, res?: WebUpdateResponse): void => {
                        if (err) {
                            finish({
                                status: committing
                                    ? 'error-unknown-outcome'
                                    : 'error-generic',
                            });
                            return;
                        }
                        finish(res ?? { status: 'error-generic' });
                    },
                );
        });
    }

    private async tryPreferredWebInstance(
        guild: Guild,
        voiceChannelId: Snowflake,
        preferredInstanceId: string,
        allocationId: Snowflake,
    ): Promise<{ instanceId: string; reserved: boolean } | null> {
        if (preferredInstanceId === this.config.id) {
            const channel = guild.channels.cache.get(voiceChannelId);
            const mainUserId = this.client.user?.id;
            if (
                mainUserId &&
                !this.isMainOccupiedInGuild(guild.id) &&
                canBotConnectToChannel(channel, mainUserId, true)
            ) {
                this.reserveAllocation(
                    this.config.id,
                    guild.id,
                    voiceChannelId,
                    allocationId,
                );
                return { instanceId: this.config.id, reserved: true };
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
            WEB_PERMISSION_BUDGET_MS,
        );
        if (!canConnect) {
            return null;
        }
        const existingOwner = this.attachOrReturnChannelOwner(
            guild.id,
            voiceChannelId,
            allocationId,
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
        return { instanceId: preferredInstanceId, reserved: true };
    }

    public async resolveWebAddInstance(
        guild: Guild,
        userVoiceChannelId: Snowflake,
        preferredInstanceId?: string,
    ): Promise<{ instanceId: string; allocationId: Snowflake } | null> {
        const connectedOwner = this.findConnectedInstanceInVoiceChannel(
            guild.id,
            userVoiceChannelId,
        );
        if (connectedOwner) {
            return { instanceId: connectedOwner, allocationId: '' };
        }
        const allocationId = `web:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        const pendingOwner = this.attachOrReturnChannelOwner(
            guild.id,
            userVoiceChannelId,
            allocationId,
        );
        if (pendingOwner) {
            return {
                instanceId: pendingOwner.instanceId,
                allocationId: pendingOwner.reserved ? allocationId : '',
            };
        }
        if (preferredInstanceId) {
            const preferred = await this.tryPreferredWebInstance(
                guild,
                userVoiceChannelId,
                preferredInstanceId,
                allocationId,
            );
            if (preferred) {
                return {
                    instanceId: preferred.instanceId,
                    allocationId: preferred.reserved ? allocationId : '',
                };
            }
        }
        const free = await this.findFreeInstanceForVoiceChannel(
            guild,
            userVoiceChannelId,
            allocationId,
            true,
            WEB_PERMISSION_BUDGET_MS,
        );
        if (!free) return null;
        return {
            instanceId: free.instanceId,
            allocationId: free.reserved ? allocationId : '',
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
    ): number {
        const version = (this.smartQueueVersions.get(guildId) ?? 0) + 1;
        this.smartQueueVersions.set(guildId, version);
        const payload: SmartQueueSyncPayload = {
            guildId,
            enabled,
            version,
            generation: this.coordinatorGeneration,
        };
        for (const entry of this.instances.values()) {
            if (entry.guildIds.has(guildId)) {
                entry.socket.emit('settings:smartQueue', payload);
            }
        }
        return version;
    }

    public broadcastStayUpdate(
        guildId: Snowflake,
        enabled: boolean,
        channelId: Snowflake | null,
        excludeInstanceId?: string,
        expectedVersion?: number,
    ): void {
        let version: number;
        if (expectedVersion !== undefined) {
            if ((this.stayVersions.get(guildId) ?? 0) !== expectedVersion) {
                return;
            }
            version = expectedVersion;
        } else {
            version = (this.stayVersions.get(guildId) ?? 0) + 1;
            this.stayVersions.set(guildId, version);
        }
        const payload: StaySyncPayload = {
            guildId,
            enabled,
            channelId,
            version,
            generation: this.coordinatorGeneration,
        };
        for (const entry of this.instances.values()) {
            if (
                entry.instanceId !== excludeInstanceId &&
                entry.guildIds.has(guildId)
            ) {
                entry.socket.emit('settings:stay', payload);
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
            if (!this.isAllocationActive(alloc, now)) {
                this.pendingAllocations.delete(key);
            }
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
        this.instanceBotBindings.clear();
        this.pendingAllocations.clear();
        this.activeWebDispatches.clear();
        this.localActiveInteractions.clear();
        this.activeInteractions.clear();
        this.messageOwners.clear();
        this.smartQueueVersions.clear();
        this.stayVersions.clear();
    }
}
