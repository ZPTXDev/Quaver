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
    InteractionAllocationCheckRequest,
    InteractionAllocationCheckResponse,
    InteractionCancelPayload,
    InteractionCompletePayload,
    PermissionCheckRequest,
    PermissionCheckResponse,
    SerializedInteraction,
    SmartQueueSyncPayload,
    StaySyncPayload,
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
import { assertValidMultiInstanceUrl } from './url';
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

const WEB_DEADLINE_SAFETY_MARGIN_MS = 500;
const CANCELED_INTERACTION_TTL_MS = 2 * 60 * 1000;

export class MultiInstanceWorker {
    private readonly client: QuaverClient;
    private readonly config: MultiInstanceWorkerConfig;
    private socket: Socket | null = null;
    private connected = false;
    private registered = false;
    private readyWaiters: Array<(ready: boolean) => void> = [];
    private onReadyCallbacks: Array<() => void> = [];
    private readonly smartQueueChains = new Map<Snowflake, Promise<void>>();
    private readonly smartQueueLatestVersion = new Map<Snowflake, number>();
    private readonly smartQueueAppliedVersion = new Map<Snowflake, number>();
    private readonly canceledInteractions = new Map<Snowflake, number>();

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

    private enqueueSmartQueueTask(
        guildId: Snowflake,
        task: () => Promise<void>,
    ): Promise<void> {
        const previous =
            this.smartQueueChains.get(guildId) ?? Promise.resolve();
        const next = previous
            .catch((): void => undefined)
            .then(task)
            .catch((error): void => {
                logger.warn({
                    message: `Smart queue sync task failed for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
                    label: 'MultiInstance',
                });
            });
        const tail = next.finally((): void => {
            if (this.smartQueueChains.get(guildId) === tail) {
                this.smartQueueChains.delete(guildId);
            }
        });
        this.smartQueueChains.set(guildId, tail);
        return tail;
    }

    private pruneCanceledInteractions(): void {
        const now = Date.now();
        for (const [id, expiresAt] of this.canceledInteractions) {
            if (expiresAt <= now) this.canceledInteractions.delete(id);
        }
    }

    public isInteractionCanceled(interactionId: Snowflake): boolean {
        const expiresAt = this.canceledInteractions.get(interactionId);
        if (expiresAt === undefined) return false;
        if (expiresAt <= Date.now()) {
            this.canceledInteractions.delete(interactionId);
            return false;
        }
        return true;
    }

    public connect(): void {
        if (this.socket) return;
        assertValidMultiInstanceUrl(this.config.mainUrl);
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
                if (this.isInteractionCanceled(serialized.id)) {
                    ack?.({ ok: false, error: 'Interaction already canceled' });
                    return;
                }
                ack?.({ ok: true });
                void this.runDispatchedInteraction(serialized);
            },
        );

        socket.on(
            'interaction:cancel',
            (payload: InteractionCancelPayload): void => {
                if (!payload?.interactionId) return;
                this.pruneCanceledInteractions();
                this.canceledInteractions.set(
                    payload.interactionId,
                    Date.now() + CANCELED_INTERACTION_TTL_MS,
                );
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
            (payload: SmartQueueSyncPayload): void => {
                if (!payload?.guildId) return;
                const version =
                    typeof payload.version === 'number'
                        ? payload.version
                        : (this.smartQueueLatestVersion.get(payload.guildId) ??
                              0) + 1;
                const latest =
                    this.smartQueueLatestVersion.get(payload.guildId) ?? 0;
                if (version < latest) return;
                this.smartQueueLatestVersion.set(payload.guildId, version);

                void this.enqueueSmartQueueTask(
                    payload.guildId,
                    async (): Promise<void> => {
                        const applied =
                            this.smartQueueAppliedVersion.get(
                                payload.guildId,
                            ) ?? 0;
                        if (version < applied) return;
                        const player = this.client.music?.players.cache.get(
                            payload.guildId,
                        );
                        if (!player) return;
                        await player.setAlternate(
                            payload.enabled,
                            undefined,
                            true,
                        );
                        this.smartQueueAppliedVersion.set(
                            payload.guildId,
                            version,
                        );
                    },
                );
            },
        );

        socket.on('settings:stay', (payload: StaySyncPayload): void => {
            if (!payload?.guildId) return;
            void this.handleStaySync(payload);
        });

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
                const receivedAt = Date.now();
                const res = await this.handleWebUpdate(req, receivedAt);
                ack?.(res);
            },
        );
    }

    private async handleStaySync(payload: StaySyncPayload): Promise<void> {
        try {
            const player = this.client.music?.players.cache.get(payload.guildId);
            const rawGuild = this.client.guilds.cache.get(payload.guildId);
            if (!player || !rawGuild) return;
            const guild = await QuaverGuild.wrap(rawGuild);
            player.reconcileStayTimeout(
                guild,
                payload.enabled,
                payload.channelId,
            );
        } catch (error) {
            logger.warn({
                message: `Failed reconciling Stay timer for guild ${payload.guildId}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'MultiInstance',
            });
        }
    }

    public sendRegistration(): void {
        if (!this.socket || !this.client.user) return;
        const socket = this.socket;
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
        socket
            .timeout(this.config.requestTimeoutMs)
            .emit(
                'instance:register',
                payload,
                (err: Error | null, ack?: InstanceRegistrationAck): void => {
                    if (socket !== this.socket) return;
                    if (err || !ack?.ok) {
                        this.registered = false;
                        logger.error({
                            message: `Failed to register secondary '${this.config.id}': ${err?.message ?? ack?.error ?? 'Unknown error'}`,
                            label: 'MultiInstance',
                        });
                        return;
                    }
                    this.registered = true;
                    this.notifyReadyWaiters(true);
                    void this.reconcileActivePlayerSettings(
                        ack.smartQueueVersions,
                    );
                },
            );
    }

    public async reconcileActivePlayerSettings(
        coordinatorVersions?: Record<Snowflake, number>,
    ): Promise<void> {
        const players = this.client.music?.players.cache;
        if (!players || players.size === 0) return;

        const guildIds = [...players.keys()];
        await Promise.all(
            guildIds.map((guildId): Promise<void> => {
                const startSeenVersion =
                    this.smartQueueLatestVersion.get(guildId) ?? 0;
                const snapshotVersion =
                    coordinatorVersions?.[guildId] ?? startSeenVersion;
                return this.enqueueSmartQueueTask(
                    guildId,
                    async (): Promise<void> => {
                        const player =
                            this.client.music?.players.cache.get(guildId);
                        if (!player) return;
                        const discordGuild =
                            this.client.guilds.cache.get(guildId);
                        if (!discordGuild) return;
                        const guild = await QuaverGuild.wrap(discordGuild);
                        const enabled =
                            Boolean(
                                await guild.settings.get<boolean>('smartqueue'),
                            ) &&
                            (await guild.features.isFeatureActive(
                                'smartqueue',
                            ));
                        // If a newer live broadcast arrived after this reconciliation snapshot,
                        // let that newer broadcast win instead of applying a stale setting.
                        const currentLatest =
                            this.smartQueueLatestVersion.get(guildId) ?? 0;
                        if (currentLatest > snapshotVersion) {
                            return;
                        }
                        if (player.memory && player.memory.alternate !== enabled) {
                            await player.setAlternate(enabled, undefined, true);
                        }
                        if (snapshotVersion > 0) {
                            this.smartQueueAppliedVersion.set(
                                guildId,
                                Math.max(
                                    this.smartQueueAppliedVersion.get(
                                        guildId,
                                    ) ?? 0,
                                    snapshotVersion,
                                ),
                            );
                        }
                    },
                );
            }),
        );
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

    public confirmWebAllocation(
        guildId: Snowflake,
        allocationId: Snowflake,
        options?: { timeoutMs?: number; commit?: boolean },
    ): Promise<boolean> {
        const socket = this.socket;
        if (!socket || !this.connected || !this.registered) {
            return Promise.resolve(false);
        }
        const timeoutMs = options?.timeoutMs ?? 2000;
        const payload: WebAllocationCheckRequest = {
            guildId,
            allocationId,
            commit: options?.commit,
        };
        return this.emitWithTimeout<WebAllocationCheckResponse>(
            'web:checkAllocation',
            payload,
            { held: false },
            timeoutMs,
        ).then((res): boolean => Boolean(res?.held));
    }

    public confirmInteractionAllocation(
        guildId: Snowflake,
        interactionId: Snowflake,
        voiceChannelId: Snowflake,
        timeoutMs = 2000,
    ): Promise<boolean> {
        const socket = this.socket;
        if (!socket || !this.connected || !this.registered) {
            return Promise.resolve(false);
        }
        if (this.isInteractionCanceled(interactionId)) {
            return Promise.resolve(false);
        }
        const payload: InteractionAllocationCheckRequest = {
            guildId,
            interactionId,
            voiceChannelId,
        };
        return this.emitWithTimeout<InteractionAllocationCheckResponse>(
            'interaction:checkAllocation',
            payload,
            { allowed: false },
            timeoutMs,
        ).then((res): boolean => Boolean(res?.allowed));
    }

    private async handleWebUpdate(
        req: WebUpdateRequest,
        receivedAt: number,
    ): Promise<WebUpdateResponse> {
        try {
            const safetyMargin =
                typeof req.timeoutMs === 'number' &&
                req.timeoutMs > WEB_DEADLINE_SAFETY_MARGIN_MS * 2
                    ? WEB_DEADLINE_SAFETY_MARGIN_MS
                    : 0;
            const relativeDeadline =
                typeof req.timeoutMs === 'number' && req.timeoutMs > 0
                    ? receivedAt + Math.max(0, req.timeoutMs - safetyMargin)
                    : undefined;
            const deadlineAt = relativeDeadline;
            const { executeWebUpdateForClient } = await import(
                '#src/events/web/update'
            );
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
        timeoutMs?: number,
    ): Promise<T> {
        const socket = this.socket;
        if (!socket || !this.connected) {
            return Promise.resolve(timeoutFallback);
        }
        const effectiveTimeout = timeoutMs ?? this.config.requestTimeoutMs;
        return new Promise<T>((resolve): void => {
            socket.timeout(effectiveTimeout).emit(
                event,
                payload,
                (err: Error | null, res?: T): void => {
                    if (err) {
                        resolve(timeoutFallback);
                        return;
                    }
                    resolve(res ?? timeoutFallback);
                },
            );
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
        if (this.isInteractionCanceled(serialized.id)) return;
        const result = await this.handleDispatchedInteraction(serialized);
        if (!this.socket || !this.connected) return;
        if (this.isInteractionCanceled(serialized.id)) return;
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

            if (this.isInteractionCanceled(serialized.id)) {
                return { ok: false, error: 'Interaction canceled' };
            }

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
        this.smartQueueChains.clear();
        this.smartQueueLatestVersion.clear();
        this.smartQueueAppliedVersion.clear();
        this.canceledInteractions.clear();
        this.notifyReadyWaiters(false);
    }
}
