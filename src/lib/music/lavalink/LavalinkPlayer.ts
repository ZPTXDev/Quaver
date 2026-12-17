import type { LavalinkNode } from './LavalinkNode';
import { isSessionNotFoundError, type PlayerAPI } from './LavalinkRest';
import { PlayerEffects } from './PlayerEffects';
import { PlayerVoice } from './PlayerVoice';
import { TypedEventEmitter } from './TypedEventEmitter';
import type {
    Filters,
    LavalinkEventMessage,
    LavalinkPlayerData,
    PlayerEvents,
    PlayerState,
    RESTPatchAPIPlayerJSONBody,
    Track,
} from './types';

export type PlayableTrack =
    | string
    | {
          encoded: string;
          userData?: Record<string, unknown>;
      };

export class LavalinkPlayer<
    TNode extends LavalinkNode = LavalinkNode,
> extends TypedEventEmitter<PlayerEvents> {
    readonly id: string;
    readonly voice: PlayerVoice;
    readonly effects: PlayerEffects;
    api: PlayerAPI;
    node: TNode;
    playing = false;
    playingTimestamp?: number;
    track: Track | null = null;
    filters: Filters = {};
    position = 0;
    volume = 100;
    paused = false;
    pausedTimestamp: number | null = null;
    lastUpdate?: number;
    private filterQueue: Promise<unknown> = Promise.resolve();
    private trackUpdateSeq = 0;
    private recoveringSession = false;

    constructor(node: TNode, id: string) {
        const session = node.ws.session;
        if (!session) {
            throw new Error('Cannot create player without a session.');
        }
        super();
        this.id = id;
        this.node = node;
        this.api = session.player(id);
        this.voice = new PlayerVoice(this);
        this.effects = new PlayerEffects(this);
    }

    get adjustedPosition(): number {
        if (this.position === 0) {
            return 0;
        }
        const length = this.track?.info?.length;
        const last = this.lastUpdate;
        if (
            (this.paused && this.pausedTimestamp === null) ||
            !length ||
            !last
        ) {
            return this.position;
        }
        const ref = this.paused
            ? (this.pausedTimestamp as number)
            : Date.now();
        return ref > last
            ? Math.min(this.position + (ref - last), length)
            : this.position;
    }

    async play(
        track: PlayableTrack,
        options: Omit<RESTPatchAPIPlayerJSONBody, 'track' | 'voice'> = {},
    ): Promise<this> {
        const trackPayload =
            typeof track === 'string'
                ? { encoded: track }
                : track.userData
                  ? { encoded: track.encoded, userData: track.userData }
                  : { encoded: track.encoded };

        return this.update({
            ...options,
            track: trackPayload,
        });
    }

    stop(
        other: Omit<RESTPatchAPIPlayerJSONBody, 'track' | 'voice'> = {},
    ): Promise<this> {
        return this.update({
            ...other,
            track: { encoded: null },
        });
    }

    pause(
        paused = true,
        other: Omit<RESTPatchAPIPlayerJSONBody, 'paused' | 'voice'> = {},
    ): Promise<this> {
        return this.update({
            ...other,
            paused,
        });
    }

    resume(
        other: Omit<RESTPatchAPIPlayerJSONBody, 'paused' | 'voice'> = {},
    ): Promise<this> {
        return this.pause(false, other);
    }

    seek(
        position: number,
        other: Omit<RESTPatchAPIPlayerJSONBody, 'position' | 'voice'> = {},
    ): Promise<this> {
        return this.update({
            ...other,
            position,
        });
    }

    setVolume(
        volume: number,
        other: Omit<RESTPatchAPIPlayerJSONBody, 'volume' | 'voice'> = {},
    ): Promise<this> {
        return this.update({
            ...other,
            volume,
        });
    }

    setFilters(filters: Filters): Promise<this>;
    setFilters<K extends keyof Filters>(
        filter: K,
        value: Filters[K],
    ): Promise<this>;
    setFilters(filter: string, value: unknown, plugin: true): Promise<this>;
    setFilters(
        arg0: Filters | keyof Filters | string,
        value?: unknown,
        plugin = false,
    ): Promise<this> {
        if (typeof arg0 === 'object') {
            return this.enqueueFilterUpdate(
                (): Promise<this> => this.update({ filters: arg0 }),
            );
        }

        return this.enqueueFilterUpdate((): Promise<this> => {
            const updatedFilters: Filters = { ...this.filters };
            if (plugin) {
                updatedFilters.pluginFilters = {
                    ...updatedFilters.pluginFilters,
                    [arg0]: value,
                };
            } else {
                (updatedFilters as Record<string, unknown>)[arg0] = value;
            }
            return this.update({ filters: updatedFilters });
        });
    }

    private enqueueFilterUpdate(task: () => Promise<this>): Promise<this> {
        const next = this.filterQueue.then(task, task);
        this.filterQueue = next.catch((): void => {
            void 0;
        });
        return next;
    }

    async fetch(): Promise<boolean> {
        const api = this.api;
        const fetched = await api.fetchOrNull();
        if (fetched && this.api === api) {
            this.patch(fetched);
        }
        return Boolean(fetched);
    }

    private syncSessionApi(): void {
        const currentSession = this.node?.ws?.session;
        if (
            currentSession &&
            this.api.session?.id &&
            this.api.session.id !== currentSession.id
        ) {
            this.api = currentSession.player(this.id);
        }
    }

    private async recoverFromSessionNotFound(
        deadSessionId?: string,
    ): Promise<boolean> {
        if (this.recoveringSession || !deadSessionId) {
            return false;
        }
        const currentSession = this.node?.ws?.session;
        if (currentSession && currentSession.id !== deadSessionId) {
            this.api = currentSession.player(this.id);
            return true;
        }
        if (this.node?.onSessionNotFound) {
            this.recoveringSession = true;
            try {
                return await this.node.onSessionNotFound(this, deadSessionId);
            } finally {
                this.recoveringSession = false;
            }
        }
        this.node?.ws?.invalidateSession(deadSessionId);
        return false;
    }

    async update(
        body: RESTPatchAPIPlayerJSONBody,
        noReplace = false,
    ): Promise<this> {
        this.syncSessionApi();
        let api = this.api;
        const isTrackMutation = body.track !== undefined;
        const trackSeq = isTrackMutation ? ++this.trackUpdateSeq : undefined;
        let updated: LavalinkPlayerData;
        try {
            updated = await api.update(body, noReplace);
        } catch (error) {
            if (!isSessionNotFoundError(error)) {
                throw error;
            }
            const recovered = await this.recoverFromSessionNotFound(
                api.session?.id,
            );
            if (!recovered) {
                throw error;
            }
            api = this.api;
            updated = await api.update(body, noReplace);
        }
        if (
            this.api === api &&
            (!isTrackMutation || this.trackUpdateSeq === trackSeq)
        ) {
            this.patch(updated);
            this.emit('updated');
        }
        return this;
    }

    patch(data: LavalinkPlayerData): this {
        this.voice.server = data.voice;
        if (data.track) {
            this.playingTimestamp =
                this.track?.encoded === data.track.encoded
                    ? (this.playingTimestamp ?? Date.now())
                    : Date.now();
            this.playing = true;
            this.track = data.track;
        } else {
            delete this.playingTimestamp;
            this.playing = false;
            this.track = null;
        }
        this.filters = data.filters ?? {};
        this.volume = data.volume;
        const wasPaused = this.paused;
        this.paused = data.paused;
        if (!data.paused) {
            this.pausedTimestamp = null;
        } else if (!wasPaused || this.pausedTimestamp === null) {
            this.pausedTimestamp = Date.now();
        }
        return this.patchWithState(data.state);
    }

    patchWithState(state: PlayerState): this {
        this.voice.latency = state.ping;
        this.voice.connected = state.connected;
        this.position = state.position;
        this.lastUpdate = state.time;
        return this;
    }

    handleEvent(event: LavalinkEventMessage): void {
        switch (event.type) {
            case 'TrackStartEvent':
                this.playing = true;
                this.playingTimestamp = Date.now();
                this.track = event.track;
                this.emit('trackStart', event.track);
                break;
            case 'TrackEndEvent':
                if (event.reason !== 'replaced') {
                    this.playing = false;
                    delete this.playingTimestamp;
                }
                this.track = null;
                this.emit('trackEnd', event.track, event.reason);
                break;
            case 'TrackExceptionEvent':
                this.emit('trackException', event.track, event.exception);
                break;
            case 'TrackStuckEvent':
                this.emit('trackStuck', event.track, event.thresholdMs);
                break;
            case 'WebSocketClosedEvent':
                this.emit(
                    'disconnected',
                    event.code,
                    event.reason,
                    event.byRemote,
                );
                break;
        }
    }
}
