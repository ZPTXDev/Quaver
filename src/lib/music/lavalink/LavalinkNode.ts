import { LavalinkPlayer } from './LavalinkPlayer';
import { LavalinkPlayerManager } from './LavalinkPlayerManager';
import { LavalinkAPI, LavalinkHttpClient } from './LavalinkRest';
import { LavalinkWSClient } from './LavalinkWSClient';
import { type EventArgs, TypedEventEmitter } from './TypedEventEmitter';
import type {
    LavalinkEventMessage,
    LavalinkStats,
    LavalinkWSClientConnectOptions,
    NodeEvents,
    NodeOptions,
    PlayerManager,
    PlayerUpdateMessage,
} from './types';

export class LavalinkNode<
    TEvents extends NodeEvents = NodeEvents,
> extends TypedEventEmitter<TEvents> {
    readonly options: NodeOptions;
    readonly players: PlayerManager<this>;
    readonly rest: LavalinkHttpClient;
    readonly ws: LavalinkWSClient;
    readonly api: LavalinkAPI;
    userId: string | undefined;
    onSessionNotFound?: (
        player: LavalinkPlayer<this>,
        deadSessionId: string,
    ) => Promise<boolean>;

    constructor(options: NodeOptions) {
        super();
        this.options = options;
        this.userId = options.discord.userId;
        this.rest = new LavalinkHttpClient({
            ...options.info,
            ...options.rest,
        });
        this.api = new LavalinkAPI(this.rest);
        this.ws = new LavalinkWSClient(this.api, {
            ...options.ws,
            userId: options.discord.userId,
        });
        this.players = this.createPlayerManager();

        this.rest.on('request', (event): void => {
            if (
                event.type === 'fail' &&
                event.response.status === 404 &&
                event.error.message.toLowerCase().includes('session not found')
            ) {
                const deadSessionId = this.extractSessionIdFromPath(
                    event.error.path,
                );
                if (deadSessionId) {
                    this.ws.invalidateSession(deadSessionId);
                }
            }
            this.emitNodeEvent('request', event);
        });
        this.ws.on('ready', (event): void => {
            this.syncPlayersToCurrentSession();
            this.emitNodeEvent('ready', event);
        });
        this.ws.on('debug', (message): void => {
            this.emitNodeEvent('debug', { system: 'ws', message });
        });
        this.ws.on('error', (error): void => {
            this.emitNodeEvent('error', error);
        });
        this.ws.on('connected', (event): void => {
            this.emitNodeEvent('connected', event);
        });
        this.ws.on('disconnected', (event): void => {
            this.emitNodeEvent('disconnected', event);
        });
        this.ws.on('pluginMessage', (op, message): void => {
            this.emitNodeEvent('pluginMessage', op, message);
        });
        this.ws.on('message', (message): void => {
            this.emitNodeEvent('message', message);
            if (message.op === 'event' || message.op === 'playerUpdate') {
                this.handlePlayerMessage(message);
            }
        });
    }

    protected createPlayerManager(): PlayerManager<this> {
        return new LavalinkPlayerManager(this);
    }

    get uptime(): number {
        return this.ws.uptime;
    }

    get stats(): LavalinkStats | null {
        return this.ws.stats;
    }

    connect(options: LavalinkWSClientConnectOptions = {}): void {
        if (options.userId) {
            this.userId = options.userId;
        }
        this.ws.connect(options);
    }

    disconnect(): void {
        this.ws.disconnect();
    }

    createPlayer(guildId: string): LavalinkPlayer<this> {
        return new LavalinkPlayer(this, guildId);
    }

    override emit<K extends keyof TEvents & string>(
        event: K,
        ...args: EventArgs<TEvents[K]>
    ): boolean {
        return this.listenerCount(event) > 0
            ? super.emit(event, ...args)
            : false;
    }

    protected emitNodeEvent<K extends keyof NodeEvents & string>(
        event: K,
        ...args: Parameters<NodeEvents[K]>
    ): boolean {
        return (
            this.emit as (...emitArgs: unknown[]) => boolean
        )(event, ...args);
    }

    private extractSessionIdFromPath(path?: string): string | null {
        if (!path) return null;
        const match = /^\/v4\/sessions\/([^/?#]+)/.exec(path);
        if (!match) return null;
        try {
            return decodeURIComponent(match[1]);
        } catch {
            return match[1];
        }
    }

    private syncPlayersToCurrentSession(): void {
        const session = this.ws.session;
        if (!session) return;
        for (const player of this.players.cache.values()) {
            if (player.api.session?.id !== session.id) {
                player.api = session.player(player.id);
            }
        }
    }

    protected handlePlayerMessage(
        message: PlayerUpdateMessage | LavalinkEventMessage,
    ): void {
        const player = this.players.resolve(message.guildId);
        if (!player) {
            this.emitNodeEvent('debug', {
                system: 'ws',
                message: `received '${message.op}' for unknown player`,
            });
            return;
        }

        if (message.op === 'playerUpdate') {
            player.patchWithState(message.state);
            return;
        }

        player.handleEvent(message);

        if (message.type === 'TrackStuckEvent') {
            this.emitNodeEvent('trackStuck', player, {
                track: message.track,
                thresholdMs: message.thresholdMs,
            });
        } else if (message.type === 'TrackExceptionEvent') {
            this.emitNodeEvent('trackException', player, {
                track: message.track,
                exception: message.exception,
            });
        }
    }
}
