import { setTimeout as delayTimeout } from 'node:timers/promises';
import WebSocket from 'ws';
import { getLavalinkURI, type LavalinkAPI, type SessionAPI } from './LavalinkRest';
import { TypedEventEmitter } from './TypedEventEmitter';
import {
    type LavalinkStats,
    type LavalinkWSClientConnectOptions,
    type LavalinkWSClientEvents,
    type LavalinkWSClientOptions,
    LavalinkWSClientState,
    type LavalinkWSMessage,
    type ReadyMessage,
    type StatsMessage,
} from './types';
import { isRecord, isValidNativeWSMessage } from './validators';

const DEFAULT_RECONNECT_DELAY_MS = 5_000;
const DEFAULT_RESUME_TIMEOUT_SECONDS = 60;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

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
    private cancellingSocket: WebSocket | null = null;
    private heartbeatTimer?: ReturnType<typeof setInterval>;
    private awaitingPong = false;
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

        if (!canConnect && !force) {
            return;
        }

        const resolvedUserId = userId ?? this.userId;
        if (!resolvedUserId) {
            throw new Error('No user id was provided.');
        }

        if (!canConnect || force) {
            this.disconnect();
            this.detachCurrentSocket();
        }

        this.userId = resolvedUserId;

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
            }).catch((cause: unknown): void => {
                this.emit(
                    'error',
                    cause instanceof Error
                        ? cause
                        : new Error('Failed to handle WebSocket close', {
                              cause,
                          }),
                );
            });
        };
        socket.onmessage = (event): void => {
            void this.onSocketMessage(socket, event.data).catch(
                (cause: unknown): void => {
                    this.emit(
                        'error',
                        cause instanceof Error
                            ? cause
                            : new Error('Failed to handle WebSocket message', {
                                  cause,
                              }),
                    );
                },
            );
        };

        socket.on('pong', (): void => {
            if (this.socket === socket) {
                this.awaitingPong = false;
            }
        });

        this.socket = socket;
        this.connectedAt = performance.now();
    }

    reconnect(): Promise<boolean> {
        this.resolveReconnection(false);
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

    invalidateSession(sessionId?: string): boolean {
        if (sessionId && this.session?.id !== sessionId) {
            return false;
        }
        this.session = null;
        this.stopHeartbeat();
        const socket = this.socket;
        if (
            socket &&
            this.state !== LavalinkWSClientState.Disconnecting &&
            (socket.readyState === WebSocket.OPEN ||
                socket.readyState === WebSocket.CONNECTING)
        ) {
            this.emit(
                'debug',
                `invalidating stale session${sessionId ? ` '${sessionId}'` : ''} and terminating WebSocket`,
            );
            socket.terminate();
        }
        return true;
    }

    disconnect(code = 1000, reason = 'closing'): boolean {
        this.abortReconnect();
        this.resolveReconnection(false);
        this.stopHeartbeat();

        const socket = this.socket;
        if (
            !socket ||
            (socket.readyState !== WebSocket.OPEN &&
                socket.readyState !== WebSocket.CONNECTING)
        ) {
            this.state = LavalinkWSClientState.Idle;
            return false;
        }

        if (socket.readyState === WebSocket.CONNECTING) {
            this.cancellingSocket = socket;
        }
        this.state = LavalinkWSClientState.Disconnecting;
        this.emit('debug', `disconnecting... code=${code}, reason=${reason}`);
        socket.close(code, reason);
        return true;
    }

    private startHeartbeat(socket: WebSocket): void {
        this.stopHeartbeat();
        const intervalMs =
            this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
        if (intervalMs <= 0 || !Number.isFinite(intervalMs)) {
            return;
        }
        this.awaitingPong = false;
        this.heartbeatTimer = setInterval((): void => {
            if (
                this.socket !== socket ||
                socket.readyState !== WebSocket.OPEN
            ) {
                this.stopHeartbeat();
                return;
            }
            if (this.awaitingPong) {
                this.emit(
                    'debug',
                    'WebSocket heartbeat timed out; terminating stale connection',
                );
                this.stopHeartbeat();
                socket.terminate();
                return;
            }
            this.awaitingPong = true;
            try {
                socket.ping();
            } catch {
                this.stopHeartbeat();
                socket.terminate();
            }
        }, intervalMs);
        this.heartbeatTimer.unref?.();
    }

    private stopHeartbeat(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
        this.awaitingPong = false;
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
        this.stopHeartbeat();
        const previous = this.socket;
        if (!previous) {
            return;
        }
        this.socket = null;
        if (this.cancellingSocket === previous) {
            this.cancellingSocket = null;
        }
        previous.onopen = null;
        previous.onmessage = null;

        if (previous.readyState !== WebSocket.CLOSED) {
            previous.onerror = (event): void => {
                void event;
            };
            previous.onclose = (): void => {
                previous.onerror = null;
                previous.onclose = null;
            };
            if (
                previous.readyState === WebSocket.OPEN ||
                previous.readyState === WebSocket.CONNECTING
            ) {
                previous.terminate();
            }
        } else {
            previous.onerror = null;
            previous.onclose = null;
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
        this.startHeartbeat(socket);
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
        if (
            this.state === LavalinkWSClientState.Disconnecting &&
            this.cancellingSocket === socket
        ) {
            this.emit(
                'debug',
                'suppressed error from intentional disconnect during handshake',
            );
            return;
        }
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
        closeInfo: { code: number; reason: string; wasClean: boolean },
    ): Promise<void> {
        if (this.cancellingSocket === socket) {
            this.cancellingSocket = null;
        }
        if (this.socket !== socket) {
            return;
        }
        this.stopHeartbeat();

        if (this.state === LavalinkWSClientState.Reconnecting) {
            this.resolveReconnection(false);
            return;
        }

        if (this.state === LavalinkWSClientState.Disconnecting) {
            this.state = LavalinkWSClientState.Idle;
            this.emit('debug', 'disconnected intentionally');
            this.emit('disconnected', { ...closeInfo, reconnecting: false });
            return;
        }

        if (!this.shouldReconnect(this.reconnectTry)) {
            this.finishReconnect(closeInfo, 'unable to reconnect');
            return;
        }

        await this.beginReconnect(closeInfo);
    }

    private async beginReconnect(closeInfo: {
        code: number;
        reason: string;
        wasClean: boolean;
    }): Promise<void> {
        this.abortReconnect();
        const abortController = new AbortController();
        this.reconnectAbort = abortController;
        this.state = LavalinkWSClientState.Reconnecting;
        try {
            this.emit('disconnected', { ...closeInfo, reconnecting: true });
        } catch (cause) {
            try {
                this.emit(
                    'error',
                    cause instanceof Error
                        ? cause
                        : new Error('Disconnected listener failed', { cause }),
                );
            } catch (emitError) {
                if (
                    !abortController.signal.aborted &&
                    this.reconnectAbort === abortController
                ) {
                    this.reconnectAbort = undefined;
                    this.state = LavalinkWSClientState.Idle;
                }
                throw emitError;
            }
        }
        if (
            abortController.signal.aborted ||
            this.reconnectAbort !== abortController
        ) {
            if (this.reconnectAbort === abortController) {
                this.reconnectAbort = undefined;
            }
            return;
        }
        await this.runReconnectLoop(abortController, closeInfo);
    }

    private finishReconnect(
        closeInfo: { code: number; reason: string; wasClean: boolean },
        debugMessage: string,
    ): void {
        this.session = null;
        this.state = LavalinkWSClientState.Idle;
        this.emit('debug', debugMessage);
        this.emit('disconnected', { ...closeInfo, reconnecting: false });
    }

    private async waitForReconnectDelay(
        duration: number,
        signal: AbortSignal,
    ): Promise<boolean> {
        try {
            await delayTimeout(duration, undefined, { signal });
            return !signal.aborted;
        } catch {
            return false;
        }
    }

    private async runReconnectLoop(
        abortController: AbortController,
        closeInfo: {
            code: number;
            reason: string;
            wasClean: boolean;
        },
    ): Promise<void> {
        const { signal } = abortController;

        try {
            while (!signal.aborted && this.reconnectAbort === abortController) {
                const done = await this.performReconnectStep(
                    abortController,
                    closeInfo,
                );
                if (done) {
                    return;
                }
            }
        } catch (error) {
            if (
                !signal.aborted &&
                this.reconnectAbort === abortController &&
                this.state === LavalinkWSClientState.Reconnecting
            ) {
                this.state = LavalinkWSClientState.Idle;
            }
            throw error;
        } finally {
            if (this.reconnectAbort === abortController) {
                this.reconnectAbort = undefined;
            }
        }
    }

    private async resolveReconnectDelay(
        abortController: AbortController,
        closeInfo: { code: number; reason: string; wasClean: boolean },
    ): Promise<{ ok: true; duration: number } | { ok: false }> {
        let duration: number | null;
        try {
            duration = await this.getReconnectDelay(this.reconnectTry);
        } catch (cause) {
            if (
                !abortController.signal.aborted &&
                this.reconnectAbort === abortController
            ) {
                this.emit(
                    'error',
                    new Error('Reconnect delay callback failed', { cause }),
                );
                if (
                    !abortController.signal.aborted &&
                    this.reconnectAbort === abortController
                ) {
                    this.finishReconnect(closeInfo, 'reconnect delay failed');
                }
            }
            return { ok: false };
        }
        if (
            abortController.signal.aborted ||
            this.reconnectAbort !== abortController
        ) {
            if (this.reconnectAbort === abortController) {
                this.state = LavalinkWSClientState.Idle;
            }
            return { ok: false };
        }
        if (duration === null) {
            this.finishReconnect(closeInfo, 'unable to reconnect');
            return { ok: false };
        }
        return { ok: true, duration };
    }

    private async performReconnectStep(
        abortController: AbortController,
        closeInfo: { code: number; reason: string; wasClean: boolean },
    ): Promise<boolean> {
        if (!this.shouldReconnect(this.reconnectTry)) {
            if (this.reconnectAbort === abortController) {
                this.finishReconnect(closeInfo, 'ran out of reconnect tries');
            }
            return true;
        }

        this.reconnectTry++;
        const resolved = await this.resolveReconnectDelay(
            abortController,
            closeInfo,
        );
        if (!resolved.ok) {
            return true;
        }

        this.emit(
            'debug',
            `attempting to reconnect in ${resolved.duration}ms, try=${this.reconnectTry}`,
        );
        const waited = await this.waitForReconnectDelay(
            resolved.duration,
            abortController.signal,
        );
        if (!waited || this.reconnectAbort !== abortController) {
            if (this.reconnectAbort === abortController) {
                this.state = LavalinkWSClientState.Idle;
            }
            return true;
        }

        return this.reconnect();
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

    private async handleReadyMessage(readyMsg: ReadyMessage): Promise<void> {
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
            resumed: readyMsg.resumed,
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
    }

    private async onSocketMessage(
        socket: WebSocket,
        data: WebSocket.Data,
    ): Promise<void> {
        if (this.socket !== socket) {
            return;
        }
        this.awaitingPong = false;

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

        if (!isRecord(payload) || typeof payload.op !== 'string') {
            this.emit(
                'error',
                new Error('Received malformed WebSocket message without op'),
            );
            return;
        }

        const op = payload.op;
        if (
            !LavalinkWSClient.NATIVE_OPS.includes(
                op as LavalinkWSMessage['op'],
            )
        ) {
            this.emit('debug', `<<< ${op}: ${text}`);
            this.emit('pluginMessage', op, payload);
            return;
        }

        if (!isValidNativeWSMessage(payload)) {
            this.emit(
                'error',
                new Error(`Received malformed '${op}' WebSocket message`),
            );
            return;
        }

        if (payload.op === 'stats') {
            this.stats = payload as StatsMessage;
        } else if (payload.op === 'ready') {
            await this.handleReadyMessage(payload);
        }

        this.emit('debug', `<<< ${payload.op}: ${text}`);
        this.emit('message', payload);
    }
}
