import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as WSConnection } from 'ws';
import { LavalinkAPI, LavalinkHttpClient } from '../LavalinkRest';
import { LavalinkWSClient } from '../LavalinkWSClient';
import { LavalinkWSClientState } from '../types';

interface ServerContext {
    port: number;
    wss: WebSocketServer;
    connections: WSConnection[];
    headers: Array<Record<string, string | string[] | undefined>>;
    close: () => Promise<void>;
}

const activeServers: ServerContext[] = [];
const activeClients: LavalinkWSClient[] = [];

async function startWsServer(): Promise<ServerContext> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve): void => {
        wss.once('listening', (): void => resolve());
    });
    const port = (wss.address() as AddressInfo).port;
    const connections: WSConnection[] = [];
    const headers: Array<Record<string, string | string[] | undefined>> = [];
    wss.on('connection', (socket, req): void => {
        headers.push(req.headers);
        connections.push(socket);
    });
    const ctx: ServerContext = {
        port,
        wss,
        connections,
        headers,
        close: (): Promise<void> =>
            new Promise((resolve): void => {
                for (const sock of connections) {
                    sock.terminate();
                }
                wss.close((): void => resolve());
            }),
    };
    activeServers.push(ctx);
    return ctx;
}

function makeWsClient(
    port: number,
    options: ConstructorParameters<typeof LavalinkWSClient>[1] = {},
    sessionUpdateImpl?: () => Promise<unknown>,
): { wsClient: LavalinkWSClient; fetchMock: ReturnType<typeof vi.fn> } {
    const fetchMock = vi.fn(
        sessionUpdateImpl ??
            (async () =>
                new Response(
                    JSON.stringify({ resuming: true, timeout: 45 }),
                    { status: 200 },
                )),
    );
    const http = new LavalinkHttpClient({
        host: '127.0.0.1',
        port,
        auth: 'test-pass',
        fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const api = new LavalinkAPI(http);
    const wsClient = new LavalinkWSClient(api, options);
    activeClients.push(wsClient);
    return { wsClient, fetchMock };
}

describe('LavalinkWSClient', () => {
    afterEach(async () => {
        while (activeClients.length > 0) {
            const client = activeClients.pop()!;
            if (
                client.state !== LavalinkWSClientState.Idle &&
                client.state !== LavalinkWSClientState.Disconnecting
            ) {
                client.disconnect();
            }
        }
        while (activeServers.length > 0) {
            await activeServers.pop()!.close();
        }
    });

    it('requires a userId, connects cleanly, configures session resuming, and decodes native and plugin messages', async () => {
        const srv = await startWsServer();
        const { wsClient: missingIdClient } = makeWsClient(srv.port);
        expect(() => missingIdClient.connect()).toThrow(
            'No user id was provided.',
        );
        expect(missingIdClient.uptime).toBe(-1);

        const { wsClient, fetchMock } = makeWsClient(srv.port, {
            userId: 'bot-1',
            clientName: 'QuaverSpec',
            resuming: { timeout: 45 },
        });
        const readyPromise = new Promise<{ resumed: boolean }>((resolve): void => {
            wsClient.once('ready', (ev): void => resolve(ev));
        });
        const statsPromise = new Promise<void>((resolve): void => {
            const onMsg = (msg: { op: string }): void => {
                if (msg.op === 'stats') {
                    wsClient.off('message', onMsg);
                    resolve();
                }
            };
            wsClient.on('message', onMsg);
        });
        const pluginPromise = new Promise<{ op: string }>((resolve): void => {
            wsClient.once('pluginMessage', (op): void => resolve({ op }));
        });
        const errors: Error[] = [];
        wsClient.on('error', (err): void => {
            errors.push(err);
        });

        wsClient.connect();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(1);
            expect(wsClient.active).toBe(true);
        });
        wsClient.connect({ force: false });
        expect(srv.connections).toHaveLength(1);

        expect(srv.headers[0]['user-id']).toBe('bot-1');
        expect(srv.headers[0]['authorization']).toBe('test-pass');
        expect(srv.headers[0]['client-name']).toBe('QuaverSpec');

        const socket = srv.connections[0];
        socket.send(
            Buffer.from(
                JSON.stringify({
                    op: 'ready',
                    resumed: false,
                    sessionId: 'sess-99',
                }),
            ),
        );
        const readyEv = await readyPromise;
        expect(readyEv.resumed).toBe(false);
        expect(wsClient.state).toBe(LavalinkWSClientState.Ready);
        expect(wsClient.session?.id).toBe('sess-99');
        expect(wsClient.uptime).toBeGreaterThanOrEqual(0);
        await vi.waitFor((): void => {
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
        expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
            resuming: true,
            timeout: 45,
        });

        const statsBuf = Buffer.from(
            JSON.stringify({
                op: 'stats',
                players: 1,
                playingPlayers: 1,
                uptime: 200,
                memory: { free: 1, used: 1, allocated: 2, reservable: 4 },
                cpu: { cores: 2, systemLoad: 0.1, lavalinkLoad: 0.1 },
                frameStats: null,
            }),
        );
        socket.send(new Uint8Array(statsBuf).buffer);
        await statsPromise;
        expect(wsClient.stats?.players).toBe(1);

        socket.send(JSON.stringify({ op: 'customPlugin', value: 7 }));
        expect(await pluginPromise).toEqual({ op: 'customPlugin' });

        socket.send('{invalid-json');
        socket.send(JSON.stringify({ noOp: true }));
        socket.send(JSON.stringify({ op: 'ready', resumed: 'bad' }));
        await vi.waitFor((): void => {
            expect(errors.length).toBeGreaterThanOrEqual(3);
        });

        const disconnected = new Promise<{ reconnecting: boolean }>(
            (resolve): void => {
                wsClient.once('disconnected', (ev): void => resolve(ev));
            },
        );
        expect(wsClient.disconnect()).toBe(true);
        expect(await disconnected).toMatchObject({ reconnecting: false });
        expect(wsClient.state).toBe(LavalinkWSClientState.Idle);
        expect(wsClient.disconnect()).toBe(false);
    });

    it('handles resuming:false, session update error, Session-Id header on resume, and force reconnect', async () => {
        const srv = await startWsServer();
        const { wsClient } = makeWsClient(
            srv.port,
            { userId: 'bot-2', resuming: false },
            async () => {
                throw new Error('session patch failed');
            },
        );
        const errs: Error[] = [];
        wsClient.on('error', (e): void => {
            errs.push(e);
        });
        wsClient.connect();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(1);
        });
        srv.connections[0].send(
            JSON.stringify({ op: 'ready', resumed: false, sessionId: 's-1' }),
        );
        await vi.waitFor((): void => {
            expect(errs.some((e) => e.message === 'Unable to update session')).toBe(
                true,
            );
        });

        wsClient.options.resuming = { timeout: 30 };
        wsClient.connect({ force: true });
        await vi.waitFor((): void => {
            expect(srv.headers).toHaveLength(2);
        });
        expect(srv.headers[1]['session-id']).toBe('s-1');
    });

    it('handles reconnect loops, delay callback failures, max tries, non-reconnecting close, and disconnect while connecting', async () => {
        const srv = await startWsServer();
        const { wsClient: noRetryClient } = makeWsClient(srv.port, {
            userId: 'bot-nr',
            reconnecting: false,
        });
        noRetryClient.connect();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(1);
        });
        const nrDc = new Promise<boolean>((resolve): void => {
            noRetryClient.once('disconnected', (ev): void =>
                resolve(ev.reconnecting),
            );
        });
        srv.connections[0].close(4000, 'drop');
        expect(await nrDc).toBe(false);
        expect(noRetryClient.state).toBe(LavalinkWSClientState.Idle);

        const { wsClient: retryClient } = makeWsClient(srv.port, {
            userId: 'bot-r',
            reconnecting: { delay: () => 25, tries: 1 },
        });
        retryClient.connect();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(2);
        });
        srv.connections[1].terminate();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(3);
        });
        const exhaustedDc = new Promise<boolean>((resolve): void => {
            retryClient.on('disconnected', (ev): void => {
                if (!ev.reconnecting) {
                    resolve(ev.reconnecting);
                }
            });
        });
        srv.connections[2].terminate();
        expect(await exhaustedDc).toBe(false);

        const { wsClient: failingDelayClient } = makeWsClient(srv.port, {
            userId: 'bot-fd',
            reconnecting: {
                delay: () => {
                    throw new Error('delay failed');
                },
                tries: 2,
            },
        });
        const fdErrs: Error[] = [];
        failingDelayClient.on('error', (e): void => {
            fdErrs.push(e);
        });
        failingDelayClient.connect();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(4);
        });
        srv.connections[3].terminate();
        await vi.waitFor((): void => {
            expect(
                fdErrs.some((e) => e.message === 'Reconnect delay callback failed'),
            ).toBe(true);
        });

        const { wsClient: handshakeCancelClient } = makeWsClient(srv.port, {
            userId: 'bot-hc',
        });
        const hcErrors: Error[] = [];
        handshakeCancelClient.on('error', (e): void => {
            hcErrors.push(e);
        });
        const hcDisconnected = new Promise<{ reconnecting: boolean }>(
            (resolve): void => {
                handshakeCancelClient.once('disconnected', (ev): void =>
                    resolve(ev),
                );
            },
        );
        handshakeCancelClient.connect();
        expect(handshakeCancelClient.disconnect()).toBe(true);
        expect(handshakeCancelClient.state).toBe(
            LavalinkWSClientState.Disconnecting,
        );
        expect(await hcDisconnected).toMatchObject({ reconnecting: false });
        expect(handshakeCancelClient.state).toBe(LavalinkWSClientState.Idle);
        expect(hcErrors).toEqual([]);
    });

    it('invalidates stale sessions without sending dead Session-Id header and terminates unresponsive sockets on heartbeat timeout', async () => {
        const srv = await startWsServer();
        const { wsClient } = makeWsClient(srv.port, {
            userId: 'bot-stale',
            reconnecting: { delay: () => 25, tries: 3 },
            resuming: { timeout: 60 },
        });
        wsClient.connect();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(1);
        });
        srv.connections[0].send(
            JSON.stringify({
                op: 'ready',
                resumed: false,
                sessionId: 'dead-sess',
            }),
        );
        await vi.waitFor((): void => {
            expect(wsClient.session?.id).toBe('dead-sess');
        });

        expect(wsClient.invalidateSession('wrong-sess')).toBe(false);
        expect(wsClient.session?.id).toBe('dead-sess');

        expect(wsClient.invalidateSession('dead-sess')).toBe(true);
        expect(wsClient.session).toBeNull();
        await vi.waitFor((): void => {
            expect(srv.connections).toHaveLength(2);
        });
        expect(srv.headers[1]['session-id']).toBeUndefined();

        const { wsClient: hbClient } = makeWsClient(srv.port, {
            userId: 'bot-hb',
            reconnecting: false,
            heartbeatIntervalMs: 30,
        });
        const hbDisconnected = new Promise<boolean>((resolve): void => {
            hbClient.once('disconnected', (ev): void =>
                resolve(ev.reconnecting),
            );
        });
        hbClient.connect();
        await vi.waitFor((): void => {
            expect(hbClient.active).toBe(true);
        });
        const sock = hbClient.socket!;
        vi.spyOn(sock, 'ping').mockImplementation((): void => undefined);
        expect(await hbDisconnected).toBe(false);
        expect(hbClient.state).toBe(LavalinkWSClientState.Idle);
    });
});
