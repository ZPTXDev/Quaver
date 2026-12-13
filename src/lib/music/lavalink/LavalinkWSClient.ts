import { setTimeout as delayTimeout } from 'node:timers/promises';
import WebSocket from 'ws';
import { getLavalinkURI, type LavalinkAPI, type SessionAPI } from './LavalinkRest';
import { TypedEventEmitter } from './TypedEventEmitter';
import {
    type LavalinkEventMessage,
    type LavalinkStats,
    type LavalinkWSClientConnectOptions,
    type LavalinkWSClientEvents,
    type LavalinkWSClientOptions,
    LavalinkWSClientState,
    type LavalinkWSMessage,
    type PlayerUpdateMessage,
    type ReadyMessage,
    type StatsMessage,
} from './types';

const DEFAULT_RECONNECT_DELAY_MS = 5_000;
const DEFAULT_RESUME_TIMEOUT_SECONDS = 60;

export class LavalinkWSClient extends TypedEventEmitter<LavalinkWSClientEvents> {
    static readonly NATIVE_OPS: readonly LavalinkWSMessage['op'][] = [
        'stats',
        'ready',
        'event',
        'playerUpdate',
    ];

    readonly api: LavalinkAPI;
    readonly options: LavalinkWSClientOptions;
    socket: WebSocket | null = null;
    session: SessionAPI | null = null;
    stats: LavalinkStats | null = null;
    state: LavalinkWSClientState = LavalinkWSClientState.Idle;
    private userId?: string;
    private reconnectionResolve?: (value: boolean) => void;
    private reconnectAbort?: AbortController;
    private connectedAt?: number;
    private readyAt?: number;
    private reconnectTry = 0;

    constructor(api: LavalinkAPI, options: LavalinkWSClientOptions = {}) {
        super();
        this.api = api;
        this.options = options;
        this.userId = options.userId;
    }

    get active(): boolean {
        return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
    }

    get uptime(): number {
        const reference = this.readyAt ?? this.connectedAt;
        return reference !== undefined ? performance.now() - reference : -1;
    }

    connect({
        userId = this.userId,
        force = false,
    }: LavalinkWSClientConnectOptions = {}): void {
        const canConnect =
            this.state === LavalinkWSClientState.Idle ||
            this.state === LavalinkWSClientState.Reconnecting;

        if (!canConnect) {
            if (!force) {
                return;
            }
            this.disconnect();
            this.detachCurrentSocket();
        }

        this.userId = userId ?? this.userId;
        if (!this.userId) {
            throw new Error('No user id was provided.');
        }

        const headers: Record<string, string> = {
            'User-Id': this.userId,
            Authorization: this.api.client.options.auth,
            'Client-Name': this.options.clientName ?? 'Quaver',
        };
        if (this.session && this.shouldResume()) {
            headers['Session-Id'] = this.session.id;
        }

        const url = new URL(
            '/v4/websocket',
            getLavalinkURI('ws', this.api.client.options),
        );
        this.emit(
            'debug',
            `creating websocket connection to ${url.toString()}; state=${this.state}`,
        );

        if (this.state !== LavalinkWSClientState.Reconnecting) {
            this.state = LavalinkWSClientState.Connecting;
        }

        this.detachCurrentSocket();
        const socket = new WebSocket(url, { headers });
        socket.onopen = (): void => {
            this.onSocketOpen(socket);
        };
        socket.onerror = (event): void => {
            this.onSocketError(socket, event);
        };
        socket.onclose = (event): void => {
            void this.onSocketClose(socket, {
                code: event.code,
                reason: event.reason,
                wasClean: event.wasClean,
            });
        };
        socket.onmessage = (event): void => {
            void this.onSocketMessage(socket, event.data);
        };

        this.socket = socket;
        this.connectedAt = performance.now();
    }

    reconnect(): Promise<boolean> {
        this.state = LavalinkWSClientState.Reconnecting;
        return new Promise<boolean>((resolve): void => {
            this.reconnectionResolve = resolve;
            try {
                this.connect();
            } catch (cause) {
                this.resolveReconnection(false);
                this.emit(
                    'error',
                    new Error('Unable to reconnect', { cause }),
                );
            }
        });
    }

    disconnect(code = 1000, reason = 'closing'): boolean {
        this.abortReconnect();
        this.resolveReconnection(false);

        const socket = this.socket;
        if (
            !socket ||
            (socket.readyState !== WebSocket.OPEN &&
                socket.readyState !== WebSocket.CONNECTING)
        ) {
            this.state = LavalinkWSClientState.Idle;
            return false;
        }

        this.state = LavalinkWSClientState.Disconnecting;
        this.emit('debug', `disconnecting... code=${code}, reason=${reason}`);
        socket.close(code, reason);
        return true;
    }

    private abortReconnect(): void {
        if (this.reconnectAbort) {
            this.reconnectAbort.abort();
            this.reconnectAbort = undefined;
        }
    }

    private resolveReconnection(ok: boolean): void {
        if (this.reconnectionResolve) {
            const resolveFn = this.reconnectionResolve;
            this.reconnectionResolve = undefined;
            resolveFn(ok);
        }
    }

    private detachCurrentSocket(): void {
        const previous = this.socket;
        if (!previous) {
            return;
        }
        this.socket = null;
        previous.onopen = null;
        previous.onerror = null;
        previous.onclose = null;
        previous.onmessage = null;
        if (
            previous.readyState === WebSocket.OPEN ||
            previous.readyState === WebSocket.CONNECTING
        ) {
            previous.terminate();
        }
    }

    private shouldResume(): boolean {
        return this.options.resuming !== false;
    }

    private shouldReconnect(attemptCount: number): boolean {
        if (this.options.reconnecting === false || !this.options.reconnecting) {
            return false;
        }
        const maxTries = this.options.reconnecting.tries ?? Infinity;
        return attemptCount < maxTries;
    }

    private async getReconnectDelay(attempt: number): Promise<number | null> {
        if (this.options.reconnecting === false) {
            return null;
        }
        const configuredDelay = this.options.reconnecting?.delay;
        return typeof configuredDelay === 'function'
            ? await configuredDelay(attempt)
            : (configuredDelay ?? DEFAULT_RECONNECT_DELAY_MS);
    }

    private onSocketOpen(socket: WebSocket): void {
        if (this.socket !== socket) {
            return;
        }
        const reconnected = this.state === LavalinkWSClientState.Reconnecting;
        this.state = LavalinkWSClientState.Handshaking;
        this.resolveReconnection(true);

        const took =
            this.connectedAt !== undefined
                ? performance.now() - this.connectedAt
                : 0;
        this.emit('debug', `connected in ${took}ms`);
        this.emit('connected', { took, reconnected });
    }

    private onSocketError(
        socket: WebSocket,
        event: { error?: unknown; message?: string },
    ): void {
        if (this.socket !== socket) {
            return;
        }
        this.resolveReconnection(false);
        const error =
            event.error instanceof Error
                ? event.error
                : new Error(
                      typeof event.error === 'string'
                          ? event.error
                          : event.message || 'WebSocket error',
                  );
        this.emit('error', error);
    }

    private async onSocketClose(
        socket: WebSocket,
        {
            code,
            reason,
            wasClean,
        }: { code: number; reason: string; wasClean: boolean },
    ): Promise<void> {
        if (this.socket !== socket) {
            return;
        }

        if (this.state === LavalinkWSClientState.Reconnecting) {
            this.resolveReconnection(false);
            return;
        }

        const wasDisconnecting =
            this.state === LavalinkWSClientState.Disconnecting;
        const willReconnect =
            !wasDisconnecting && this.shouldReconnect(this.reconnectTry);

        if (wasDisconnecting) {
            this.emit('disconnected', {
                code,
                reason,
                wasClean,
                reconnecting: false,
            });
            this.state = LavalinkWSClientState.Idle;
            this.emit('debug', 'disconnected intentionally');
            return;
        }

        if (!willReconnect) {
            this.state = LavalinkWSClientState.Idle;
            this.emit('debug', 'unable to reconnect');
            this.emit('disconnected', {
                code,
                reason,
                wasClean,
                reconnecting: false,
            });
            return;
        }

        this.state = LavalinkWSClientState.Reconnecting;
        this.emit('disconnected', {
            code,
            reason,
            wasClean,
            reconnecting: true,
        });

        this.abortReconnect();
        const abortController = new AbortController();
        this.reconnectAbort = abortController;
        const { signal } = abortController;

        while (!signal.aborted) {
            if (!this.shouldReconnect(this.reconnectTry)) {
                this.state = LavalinkWSClientState.Idle;
                if (this.reconnectAbort === abortController) {
                    this.reconnectAbort = undefined;
                }
                this.emit('debug', 'ran out of reconnect tries');
                this.emit('disconnected', {
                    code,
                    reason,
                    wasClean,
                    reconnecting: false,
                });
                return;
            }

            this.reconnectTry++;
            const duration = await this.getReconnectDelay(this.reconnectTry);
            if (duration === null || signal.aborted) {
                this.state = LavalinkWSClientState.Idle;
                if (this.reconnectAbort === abortController) {
                    this.reconnectAbort = undefined;
                }
                if (!signal.aborted) {
                    this.emit('debug', 'unable to reconnect');
                    this.emit('disconnected', {
                        code,
                        reason,
                        wasClean,
                        reconnecting: false,
                    });
                }
                return;
            }

            this.emit(
                'debug',
                `attempting to reconnect in ${duration}ms, try=${this.reconnectTry}`,
            );
            try {
                await delayTimeout(duration, undefined, { signal });
            } catch {
                this.state = LavalinkWSClientState.Idle;
                if (this.reconnectAbort === abortController) {
                    this.reconnectAbort = undefined;
                }
                return;
            }

            if (signal.aborted) {
                this.state = LavalinkWSClientState.Idle;
                if (this.reconnectAbort === abortController) {
                    this.reconnectAbort = undefined;
                }
                return;
            }

            const ok = await this.reconnect();
            if (ok || signal.aborted) {
                if (this.reconnectAbort === abortController) {
                    this.reconnectAbort = undefined;
                }
                return;
            }
        }
    }

    private decodeRawData(data: WebSocket.Data): string {
        if (typeof data === 'string') {
            return data;
        }
        if (Array.isArray(data)) {
            return Buffer.concat(data).toString('utf8');
        }
        if (data instanceof ArrayBuffer) {
            return Buffer.from(data).toString('utf8');
        }
        return data.toString('utf8');
    }

    private async onSocketMessage(
        socket: WebSocket,
        data: WebSocket.Data,
    ): Promise<void> {
        if (this.socket !== socket) {
            return;
        }

        const text = this.decodeRawData(data);
        let payload: unknown;
        try {
            payload = JSON.parse(text);
        } catch (cause) {
            this.emit(
                'error',
                new Error('Unable to decode WebSocket message', { cause }),
            );
            return;
        }

        if (
            typeof payload !== 'object' ||
            payload === null ||
            typeof (payload as Record<string, unknown>).op !== 'string'
        ) {
            this.emit(
                'error',
                new Error('Received malformed WebSocket message without op'),
            );
            return;
        }

        const record = payload as Record<string, unknown>;
        const op = record.op as string;
        if (
            !LavalinkWSClient.NATIVE_OPS.includes(
                op as LavalinkWSMessage['op'],
            )
        ) {
            this.emit('debug', `<<< ${op}: ${text}`);
            this.emit('pluginMessage', op, record);
            return;
        }

        const message = payload as LavalinkWSMessage;
        if (message.op === 'stats') {
            this.stats = message as StatsMessage;
        } else if (message.op === 'ready') {
            const readyMsg = message as ReadyMessage;
            this.reconnectTry = 0;
            this.readyAt = performance.now();
            this.state = LavalinkWSClientState.Ready;
            this.session = this.api.session(readyMsg.sessionId);

            const took =
                this.connectedAt !== undefined
                    ? performance.now() - this.connectedAt
                    : 0;
            this.emit('ready', {
                took,
                resumed: Boolean(readyMsg.resumed),
            });

            try {
                if (this.options.resuming !== false) {
                    const timeoutSeconds =
                        typeof this.options.resuming === 'object' &&
                        this.options.resuming?.timeout !== undefined
                            ? this.options.resuming.timeout
                            : DEFAULT_RESUME_TIMEOUT_SECONDS;
                    await this.session.update({
                        resuming: true,
                        timeout: timeoutSeconds,
                    });
                } else {
                    await this.session.update({ resuming: false });
                }
            } catch (cause) {
                this.emit(
                    'error',
                    new Error('Unable to update session', { cause }),
                );
            }
        } else if (message.op === 'playerUpdate') {
            // Typed narrowing check only; forwarded below via message event.
            void (message as PlayerUpdateMessage);
        } else if (message.op === 'event') {
            void (message as LavalinkEventMessage);
        }

        this.emit('debug', `<<< ${message.op}: ${text}`);
        this.emit('message', message);
    }
}
