import type { QuaverClient } from '#src/lib/QuaverClient';
import { QuaverGuild } from '#src/lib/guild';
import { logger } from '#src/lib/logger';
import { settings } from '#src/lib/util/settings';
import type { GuildBasedChannel, GuildMember, Snowflake, User } from 'discord.js';
import { io as createClientSocket, type Socket } from 'socket.io-client';
import { canBotConnectToChannel } from './permissions';
import { createRemoteInteraction } from './RemoteInteraction';
import type {
    DataProxyRequest,
    DataProxyResponse,
    DispatchAck,
    InstanceGuildUpdate,
    InstanceRegistration,
    InstanceRegistrationAck,
    InstanceVoiceUpdate,
    InteractionActionRequest,
    InteractionActionResponse,
    InteractionCompletePayload,
    PermissionCheckRequest,
    PermissionCheckResponse,
    SerializedInteraction,
    SmartQueueSyncPayload,
    WebAllocationCheckRequest,
    WebAllocationCheckResponse,
    WebGuildSummaryRequest,
    WebGuildSummaryResponse,
    WebPlaybackEventPayload,
    WebPlayerRequest,
    WebPlayerResponse,
    WebUpdateRequest,
    WebUpdateResponse,
} from './types';
import {
    getLocalGuildPlaybackSummary,
    serializeWebPlayerState,
    shouldSecondaryForwardWebEvent,
} from './webHelpers';

export interface MultiInstanceWorkerConfig {
    id: string;
    secret: string;
    mainUrl: string;
    namespace: string;
    requestTimeoutMs: number;
}

export class MultiInstanceWorker {
    private readonly client: QuaverClient;
    private readonly config: MultiInstanceWorkerConfig;
    private socket: Socket | null = null;
    private connected = false;
    private registered = false;
    private readyWaiters: Array<(ready: boolean) => void> = [];
    private onReadyCallbacks: Array<() => void> = [];
    private readonly syncingSmartQueueGuilds = new Set<Snowflake>();

    constructor(
        client: QuaverClient,
        config?: Partial<MultiInstanceWorkerConfig>,
    ) {
        this.client = client;
        const mi = settings.multiInstance;
        this.config = {
            id: config?.id ?? mi?.id ?? 'secondary',
            secret: config?.secret ?? mi?.secret ?? '',
            mainUrl: config?.mainUrl ?? mi?.mainUrl ?? 'http://localhost:3000',
            namespace: config?.namespace ?? mi?.namespace ?? '/multi-instance',
            requestTimeoutMs:
                config?.requestTimeoutMs ?? mi?.requestTimeoutMs ?? 15000,
        };
    }

    public get isConnected(): boolean {
        return this.connected;
    }

    public get isReady(): boolean {
        return this.connected && this.registered;
    }

    public get instanceId(): string {
        return this.config.id;
    }

    public onReadyOnce(callback: () => void): void {
        if (this.isReady) {
            queueMicrotask(callback);
            return;
        }
        this.onReadyCallbacks.push(callback);
    }

    public waitUntilReady(timeoutMs?: number): Promise<boolean> {
        if (this.isReady) return Promise.resolve(true);
        const waitMs = timeoutMs ?? this.config.requestTimeoutMs;
        return new Promise<boolean>((resolve): void => {
            const onReady = (ready: boolean): void => {
                clearTimeout(timer);
                resolve(ready);
            };
            const timer = setTimeout((): void => {
                this.readyWaiters = this.readyWaiters.filter(
                    (fn): boolean => fn !== onReady,
                );
                resolve(false);
            }, waitMs);
            this.readyWaiters.push(onReady);
        });
    }

    private notifyReadyWaiters(ready: boolean): void {
        const waiters = this.readyWaiters;
        this.readyWaiters = [];
        for (const fn of waiters) {
            fn(ready);
        }
        if (ready) {
            const callbacks = this.onReadyCallbacks;
            this.onReadyCallbacks = [];
            for (const cb of callbacks) {
                try {
                    cb();
                } catch (error) {
                    logger.error({
                        message: `Ready callback failed: ${error instanceof Error ? error.message : String(error)}`,
                        label: 'MultiInstance',
                    });
                }
            }
        }
    }

    public connect(): void {
        if (this.socket) return;
        const base = this.config.mainUrl.replace(/\/+$/, '');
        const url = `${base}${this.config.namespace}`;
        const socket = createClientSocket(url, {
            auth: {
                secret: this.config.secret,
                instanceId: this.config.id,
            },
            reconnection: true,
            reconnectionDelay: 2000,
            reconnectionDelayMax: 15000,
        });
        this.socket = socket;

        socket.on('connect', (): void => {
            this.connected = true;
            this.registered = false;
            logger.info({
                message: `Connected to main instance at ${url} as '${this.config.id}'.`,
                label: 'MultiInstance',
            });
            this.sendRegistration();
        });

        socket.on('disconnect', (reason): void => {
            this.connected = false;
            this.registered = false;
            logger.warn({
                message: `Disconnected from main instance (${reason}).`,
                label: 'MultiInstance',
            });
        });

        socket.on('connect_error', (err): void => {
            logger.error({
                message: `Connection error to main instance: ${err.message}`,
                label: 'MultiInstance',
            });
        });

        socket.on(
            'interaction:dispatch',
            (
                serialized: SerializedInteraction,
                ack?: (res: DispatchAck) => void,
            ): void => {
                ack?.({ ok: true });
                void this.runDispatchedInteraction(serialized);
            },
        );

        socket.on(
            'permissions:check',
            (
                req: PermissionCheckRequest,
                ack?: (res: PermissionCheckResponse) => void,
            ): void => {
                const canConnect = this.checkLocalPermissions(req);
                ack?.({ canConnect });
            },
        );

        socket.on(
            'settings:smartQueue',
            async (payload: SmartQueueSyncPayload): Promise<void> => {
                const player = this.client.music?.players.cache.get(
                    payload.guildId,
                );
                if (player) {
                    this.syncingSmartQueueGuilds.add(payload.guildId);
                    try {
                        await player.setAlternate(payload.enabled);
                    } finally {
                        this.syncingSmartQueueGuilds.delete(payload.guildId);
                    }
                }
            },
        );

        socket.on(
            'web:requestPlayer',
            async (
                req: WebPlayerRequest,
                ack?: (res: WebPlayerResponse) => void,
            ): Promise<void> => {
                const res = await this.handleWebRequestPlayer(req);
                ack?.(res);
            },
        );

        socket.on(
            'web:guildSummaries',
            (
                req: WebGuildSummaryRequest,
                ack?: (res: WebGuildSummaryResponse) => void,
            ): void => {
                ack?.(this.handleWebGuildSummaries(req));
            },
        );

        socket.on(
            'web:update',
            async (
                req: WebUpdateRequest,
                ack?: (res: WebUpdateResponse) => void,
            ): Promise<void> => {
                const res = await this.handleWebUpdate(req);
                ack?.(res);
            },
        );
    }

    public sendRegistration(): void {
        if (!this.socket || !this.client.user) return;
        const voiceChannels: Record<Snowflake, Snowflake> = {};
        for (const [guildId, guild] of this.client.guilds.cache) {
            const playerChannel =
                this.client.music?.players.cache.get(guildId)?.voice.channelId;
            const channelId = playerChannel ?? guild.members.me?.voice.channelId;
            if (channelId) {
                voiceChannels[guildId] = channelId;
            }
        }
        const payload: InstanceRegistration = {
            instanceId: this.config.id,
            botUserId: this.client.user.id,
            botTag: this.client.user.tag,
            guildIds: [...this.client.guilds.cache.keys()],
            voiceChannels,
        };
        this.socket.emit(
            'instance:register',
            payload,
            (ack?: InstanceRegistrationAck): void => {
                if (!ack?.ok) {
                    this.registered = false;
                    logger.error({
                        message: `Failed to register secondary '${this.config.id}': ${ack?.error ?? 'Unknown error'}`,
                        label: 'MultiInstance',
                    });
                    return;
                }
                this.registered = true;
                this.notifyReadyWaiters(true);
                void this.reconcileActivePlayerSettings();
            },
        );
    }

    public async reconcileActivePlayerSettings(): Promise<void> {
        const players = this.client.music?.players.cache;
        if (!players || players.size === 0) return;

        for (const [guildId, player] of players) {
            try {
                const discordGuild = this.client.guilds.cache.get(guildId);
                if (!discordGuild) continue;
                const guild = await QuaverGuild.wrap(discordGuild);
                const enabled =
                    Boolean(await guild.settings.get<boolean>('smartqueue')) &&
                    (await guild.features.isFeatureActive('smartqueue'));
                if (player.memory && player.memory.alternate !== enabled) {
                    await player.setAlternate(enabled);
                }
            } catch (error) {
                logger.warn({
                    message: `Failed reconciling smartqueue setting for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
                    label: 'MultiInstance',
                });
            }
        }
    }

    public reportVoiceState(
        guildId: Snowflake,
        channelId: Snowflake | null,
    ): void {
        if (!this.socket || !this.connected) return;
        const payload: InstanceVoiceUpdate = { guildId, channelId };
        this.socket.emit('instance:voiceUpdate', payload);
    }

    public forwardWebUpdate(
        guildId: Snowflake,
        event: string,
        args: unknown[],
    ): void {
        if (!this.socket || !this.connected || !this.registered) return;
        if (!shouldSecondaryForwardWebEvent(event)) return;
        if (
            event === 'smartQueueFeatureUpdate' &&
            this.syncingSmartQueueGuilds.has(guildId)
        ) {
            return;
        }
        const payload: WebPlaybackEventPayload = { guildId, event, args };
        this.socket.emit('web:playbackEvent', payload);
    }

    private async handleWebRequestPlayer(
        req: WebPlayerRequest,
    ): Promise<WebPlayerResponse> {
        try {
            const player = await this.client.music?.players.fetch(req.guildId);
            return {
                ok: true,
                player: serializeWebPlayerState(
                    this.client,
                    req.guildId,
                    player,
                    this.config.id,
                ),
            };
        } catch (error) {
            return {
                ok: false,
                player: null,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    private handleWebGuildSummaries(
        req: WebGuildSummaryRequest,
    ): WebGuildSummaryResponse {
        const summaries: WebGuildSummaryResponse['summaries'] = {};
        for (const guildId of req.guildIds ?? []) {
            if (!this.client.guilds.cache.has(guildId)) continue;
            summaries[guildId] = getLocalGuildPlaybackSummary(
                this.client,
                guildId,
            );
        }
        return { summaries };
    }

    public async confirmWebAllocation(
        guildId: Snowflake,
        allocationId: Snowflake,
        timeoutMs = 2000,
    ): Promise<boolean> {
        const socket = this.socket;
        if (!socket || !this.connected || !this.registered) {
            return false;
        }
        return new Promise<boolean>((resolve): void => {
            const timer = setTimeout((): void => resolve(false), timeoutMs);
            const payload: WebAllocationCheckRequest = {
                guildId,
                allocationId,
            };
            socket.emit(
                'web:checkAllocation',
                payload,
                (res?: WebAllocationCheckResponse): void => {
                    clearTimeout(timer);
                    resolve(Boolean(res?.held));
                },
            );
        });
    }

    private async handleWebUpdate(
        req: WebUpdateRequest,
    ): Promise<WebUpdateResponse> {
        try {
            const { executeWebUpdateForClient } = await import(
                '#src/events/web/update'
            );
            const deadlineAt =
                typeof req.timeoutMs === 'number' && req.timeoutMs > 0
                    ? Date.now() + req.timeoutMs
                    : undefined;
            return await executeWebUpdateForClient(
                this.client,
                req.guildId,
                req.user,
                req.item,
                {
                    expectedVoiceChannelId: req.expectedVoiceChannelId,
                    allocationId: req.allocationId,
                    deadlineAt,
                },
            );
        } catch (error) {
            logger.error({
                message: `Failed handling remote web update for guild ${req.guildId}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'MultiInstance',
            });
            return { status: 'error-generic' };
        }
    }

    public reportGuildChange(guildId: Snowflake, joined: boolean): void {
        if (!this.socket || !this.connected) return;
        const payload: InstanceGuildUpdate = { guildId, joined };
        this.socket.emit('instance:guildUpdate', payload);
    }

    public sendInteractionAction(
        request: InteractionActionRequest,
    ): Promise<InteractionActionResponse> {
        return this.emitWithTimeout<InteractionActionResponse>(
            'interaction:action',
            request,
            { ok: false, error: 'Main instance request timed out' },
        );
    }

    public sendDataProxyRequest(
        request: DataProxyRequest,
    ): Promise<DataProxyResponse> {
        return this.emitWithTimeout<DataProxyResponse>(
            'data:request',
            request,
            { ok: false, error: 'Main instance data request timed out' },
        );
    }

    private emitWithTimeout<T>(
        event: string,
        payload: unknown,
        timeoutFallback: T,
    ): Promise<T> {
        const socket = this.socket;
        if (!socket || !this.connected) {
            return Promise.resolve(timeoutFallback);
        }
        return new Promise<T>((resolve): void => {
            const timer = setTimeout(
                (): void => resolve(timeoutFallback),
                this.config.requestTimeoutMs,
            );
            socket.emit(event, payload, (res?: T): void => {
                clearTimeout(timer);
                resolve(res ?? timeoutFallback);
            });
        });
    }

    private checkLocalPermissions(req: PermissionCheckRequest): boolean {
        const botUserId = this.client.user?.id;
        if (!botUserId) return false;
        const guild = this.client.guilds.cache.get(req.guildId);
        const channel = guild?.channels.cache.get(req.channelId);
        return canBotConnectToChannel(
            channel,
            botUserId,
            Boolean(req.requireSendMessages),
        );
    }

    private async runDispatchedInteraction(
        serialized: SerializedInteraction,
    ): Promise<void> {
        const result = await this.handleDispatchedInteraction(serialized);
        if (!this.socket || !this.connected) return;
        const completion: InteractionCompletePayload = {
            interactionId: serialized.id,
            guildId: serialized.guildId,
            ok: result.ok,
            error: result.error,
        };
        this.socket.emit('interaction:complete', completion);
    }

    private async handleDispatchedInteraction(
        serialized: SerializedInteraction,
    ): Promise<DispatchAck> {
        try {
            const guild = serialized.guildId
                ? (this.client.guilds.cache.get(serialized.guildId) ??
                  (await this.client.guilds.fetch(serialized.guildId)))
                : null;
            const channel =
                guild && serialized.channelId
                    ? ((guild.channels.cache.get(serialized.channelId) ??
                          (await guild.channels.fetch(
                              serialized.channelId,
                          ))) as GuildBasedChannel | null)
                    : null;
            let member: GuildMember | null = null;
            if (guild) {
                member =
                    guild.members.cache.get(serialized.userId) ??
                    (await guild.members
                        .fetch(serialized.userId)
                        .catch((): null => null));
            }
            const user: User =
                member?.user ??
                this.client.users.cache.get(serialized.userId) ??
                (await this.client.users.fetch(serialized.userId));

            const remoteInteraction = createRemoteInteraction(serialized, {
                client: this.client,
                guild,
                channel,
                member,
                user,
                sendAction: (req): Promise<InteractionActionResponse> =>
                    this.sendInteractionAction(req),
            });

            await this.client.interactionHandler.handle(remoteInteraction);
            return { ok: true };
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);
            logger.error({
                message: `Failed handling dispatched interaction ${serialized.id}: ${message}`,
                label: 'MultiInstance',
            });
            return { ok: false, error: message };
        }
    }

    public disconnect(): void {
        if (!this.socket) return;
        this.socket.disconnect();
        this.socket = null;
        this.connected = false;
        this.registered = false;
        this.onReadyCallbacks = [];
        this.notifyReadyWaiters(false);
    }
}
