import { afterEach, describe, expect, it, vi } from 'vitest';
import { LavalinkNode } from '../LavalinkNode';
import { LavalinkPlayer } from '../LavalinkPlayer';
import { BulkDestroyError, LavalinkPlayerManager } from '../LavalinkPlayerManager';
import { LavalinkWSClientState } from '../types';

const sampleTrack = {
    encoded: 'enc-track-1',
    info: {
        identifier: 'id-1',
        isSeekable: true,
        author: 'Artist',
        length: 60000,
        isStream: false,
        position: 0,
        title: 'Song 1',
        uri: 'https://example.com/1',
        artworkUrl: null,
        isrc: null,
        sourceName: 'youtube',
    },
    pluginInfo: {},
    userData: {},
};

function makePlayerPayload(overrides: Record<string, unknown> = {}): any {
    return {
        guildId: 'guild-1',
        track: sampleTrack,
        volume: 85,
        paused: false,
        state: { time: Date.now(), position: 1000, connected: true, ping: 20 },
        voice: {
            token: 'v-tok',
            endpoint: 'sin.discord.media:443',
            sessionId: 'v-sess',
            channelId: 'vc-1',
        },
        filters: {},
        ...overrides,
    };
}

function createNodeWithSession(): {
    node: LavalinkNode;
    playerApiMock: Record<string, ReturnType<typeof vi.fn>>;
    sessionApiMock: Record<string, any>;
} {
    const node = new LavalinkNode({
        info: { host: '127.0.0.1', port: 2333, auth: 'pw' },
        discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
    });
    const playerApiMock = {
        fetch: vi.fn(async () => makePlayerPayload()),
        fetchOrNull: vi.fn(async () => makePlayerPayload()),
        update: vi.fn(async () => makePlayerPayload()),
        delete: vi.fn(async () => undefined),
        remove: vi.fn(async () => true),
    };
    const sessionApiMock = {
        id: 'sess-1',
        player: vi.fn(() => playerApiMock),
        players: vi.fn(async () => [makePlayerPayload({ guildId: 'guild-remote' })]),
        update: vi.fn(async () => ({ resuming: true, timeout: 60 })),
    };
    node.ws.session = sessionApiMock as any;
    return { node, playerApiMock, sessionApiMock };
}

describe('LavalinkPlayer, LavalinkPlayerManager, and LavalinkNode', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('requires an active session to create LavalinkPlayer and supports playback controls, filters, fetch, and adjustedPosition', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(10000);

        const emptyNode = new LavalinkNode({
            info: { host: '127.0.0.1', port: 2333, auth: 'pw' },
            discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
        });
        expect(() => new LavalinkPlayer(emptyNode, 'guild-1')).toThrow(
            'Cannot create player without a session.',
        );

        const { node, playerApiMock } = createNodeWithSession();
        const player = new LavalinkPlayer(node, 'guild-1');

        expect(player.adjustedPosition).toBe(0);
        await player.play('enc-raw');
        expect(playerApiMock.update).toHaveBeenLastCalledWith(
            { track: { encoded: 'enc-raw' } },
            false,
        );

        await player.play({ encoded: 'enc-u', userData: { tag: 1 } });
        expect(playerApiMock.update).toHaveBeenLastCalledWith(
            { track: { encoded: 'enc-u', userData: { tag: 1 } } },
            false,
        );

        await player.stop();
        expect(playerApiMock.update).toHaveBeenLastCalledWith(
            { track: { encoded: null } },
            false,
        );

        await player.pause();
        await player.resume();
        await player.seek(15000);
        await player.setVolume(70);
        await player.setFilters({ volume: 0.9 });
        await player.setFilters('karaoke', { level: 1 });
        await player.setFilters('sponsorblock', { enabled: true }, true);

        expect(await player.fetch()).toBe(true);
        playerApiMock.fetchOrNull.mockResolvedValueOnce(null);
        expect(await player.fetch()).toBe(false);

        player.patch(
            makePlayerPayload({
                paused: false,
                state: { time: 10000, position: 5000, connected: true, ping: 5 },
            }),
        );
        vi.setSystemTime(12500);
        expect(player.adjustedPosition).toBe(7500);

        player.patch(
            makePlayerPayload({
                paused: true,
                state: { time: 10000, position: 5000, connected: true, ping: 5 },
            }),
        );
        expect(player.pausedTimestamp).toBe(12500);
        expect(player.adjustedPosition).toBe(7500);

        player.patch(makePlayerPayload({ track: null, paused: false }));
        expect(player.playing).toBe(false);
        expect(player.track).toBeNull();
    });

    it('dispatches all 5 Lavalink track/ws events and forwards node WS/REST events cleanly', () => {
        const { node } = createNodeWithSession();
        const player = node.players.create('guild-1');

        const seen: string[] = [];
        node.on('ready', (): void => {
            seen.push('node:ready');
        });
        node.on('connected', (): void => {
            seen.push('node:connected');
        });
        node.on('disconnected', (): void => {
            seen.push('node:disconnected');
        });
        node.on('error', (): void => {
            seen.push('node:error');
        });
        node.on('debug', (d): void => {
            seen.push(`node:debug:${d.system}`);
        });
        node.on('request', (): void => {
            seen.push('node:request');
        });
        node.on('pluginMessage', (op): void => {
            seen.push(`node:plugin:${op}`);
        });
        node.on('trackStuck', (_p, payload): void => {
            seen.push(`node:stuck:${payload.thresholdMs}`);
        });
        node.on('trackException', (_p, payload): void => {
            seen.push(`node:exc:${payload.exception.cause}`);
        });
        player.on('trackStart', (): void => {
            seen.push('p:start');
        });
        player.on('trackEnd', (_t, r): void => {
            seen.push(`p:end:${r}`);
        });
        player.on('disconnected', (code): void => {
            seen.push(`p:dc:${code}`);
        });

        node.ws.emit('ready', { took: 5, resumed: false });
        node.ws.emit('connected', { took: 3, reconnected: false });
        node.ws.emit('disconnected', { code: 1000, reason: 'ok', wasClean: true, reconnecting: false });
        node.ws.emit('error', new Error('ws err'));
        node.ws.emit('debug', 'hello');
        node.rest.emit('request', {
            type: 'error',
            finished: false,
            reason: 'HTTP',
            cause: new Error('net'),
            prepared: { url: 'http://x', init: {} },
        });
        node.ws.emit('pluginMessage', 'sponsorblock', {});

        node.ws.emit('message', {
            op: 'playerUpdate',
            guildId: 'guild-1',
            state: { time: 500, position: 200, connected: true, ping: 14 },
        });
        expect(player.position).toBe(200);
        expect(player.voice.latency).toBe(14);

        node.ws.emit('message', {
            op: 'event',
            type: 'TrackStartEvent',
            guildId: 'guild-1',
            track: sampleTrack,
        });
        node.ws.emit('message', {
            op: 'event',
            type: 'TrackStuckEvent',
            guildId: 'guild-1',
            track: sampleTrack,
            thresholdMs: 3000,
        });
        node.ws.emit('message', {
            op: 'event',
            type: 'TrackExceptionEvent',
            guildId: 'guild-1',
            track: sampleTrack,
            exception: { message: null, severity: 'common', cause: 'IOErr' },
        });
        node.ws.emit('message', {
            op: 'event',
            type: 'WebSocketClosedEvent',
            guildId: 'guild-1',
            code: 4014,
            reason: 'closed',
            byRemote: true,
        });
        node.ws.emit('message', {
            op: 'event',
            type: 'TrackEndEvent',
            guildId: 'guild-1',
            track: sampleTrack,
            reason: 'finished',
        });
        node.ws.emit('message', {
            op: 'playerUpdate',
            guildId: 'unknown-guild',
            state: { time: 1, position: 0, connected: false, ping: -1 },
        });

        expect(seen).toEqual([
            'node:ready',
            'node:connected',
            'node:disconnected',
            'node:error',
            'node:debug:ws',
            'node:request',
            'node:plugin:sponsorblock',
            'p:start',
            'node:stuck:3000',
            'node:exc:IOErr',
            'p:dc:4014',
            'p:end:finished',
            'node:debug:ws',
        ]);
        expect(node.uptime).toBe(node.ws.uptime);
        expect(node.stats).toBeNull();
        node.disconnect();
        expect(node.ws.state).toBe(LavalinkWSClientState.Idle);
    });

    it('manages players in LavalinkPlayerManager including fetch, voice delegation, and BulkDestroyError', async () => {
        const { node, playerApiMock } = createNodeWithSession();
        const manager = new LavalinkPlayerManager(node);

        const created = manager.create('guild-1');
        expect(manager.has('guild-1')).toBe(true);
        expect(manager.resolve('guild-1')).toBe(created);
        expect(manager.create('guild-1')).toBe(created);

        const allUncached = await manager.fetch();
        expect(allUncached).toHaveLength(1);
        expect(manager.has('guild-remote')).toBe(false);

        const allCached = await manager.fetch(true);
        expect(allCached).toHaveLength(1);
        expect(manager.has('guild-remote')).toBe(true);

        expect(await manager.fetch('guild-1')).toBe(created);
        expect(
            await manager.fetch('guild-2', { cache: true, force: true }),
        ).toBeDefined();
        expect(manager.has('guild-2')).toBe(true);

        playerApiMock.fetchOrNull.mockResolvedValueOnce(null);
        expect(await manager.fetch('missing-guild')).toBeUndefined();

        expect(
            await manager.handleVoiceUpdate({
                guild_id: 'unknown',
                user_id: 'bot-1',
                channel_id: 'vc-1',
                session_id: 's',
            }),
        ).toBe(false);
        expect(
            await manager.handleVoiceUpdate({
                guild_id: 'guild-1',
                user_id: 'bot-1',
                channel_id: 'vc-1',
                session_id: 's',
            }),
        ).toBe(true);

        expect(await manager.destroy('missing', false)).toBe(false);
        expect(await manager.destroy('missing', true)).toBe(true);
        expect(await manager.destroy('guild-2')).toBe(true);
        expect(manager.has('guild-2')).toBe(false);

        playerApiMock.remove.mockRejectedValueOnce(new Error('boom'));
        await expect(manager.destroy()).rejects.toBeInstanceOf(
            BulkDestroyError,
        );
    });

    it('syncs cached players on ws ready, invalidates dead sessions on 404 Session not found, and retries on rotated session', async () => {
        const { LavalinkAPIError } = await import('../LavalinkRest');
        const { node } = createNodeWithSession();
        const oldApi = {
            session: { id: 'sess-1' },
            update: vi.fn(async () => {
                throw new LavalinkAPIError(
                    {
                        timestamp: Date.now(),
                        status: 404,
                        error: 'Not Found',
                        message: 'Session not found',
                        path: '/v4/sessions/sess-1/players/guild-1',
                    },
                    404,
                );
            }),
        };
        const newApi = {
            session: { id: 'sess-2' },
            update: vi.fn(async () => makePlayerPayload()),
        };
        const session2 = {
            id: 'sess-2',
            player: vi.fn(() => newApi),
            players: vi.fn(async () => []),
            update: vi.fn(async () => ({ resuming: true, timeout: 60 })),
        };
        const player = node.players.create('guild-1');
        player.api = oldApi as any;

        node.ws.session = session2 as any;
        node.ws.emit('ready', { took: 5, resumed: false });
        expect(player.api).toBe(newApi);

        player.api = oldApi as any;
        await player.play('enc-retry');
        expect(newApi.update).toHaveBeenCalledTimes(1);

        const invalidateSpy = vi.spyOn(node.ws, 'invalidateSession');
        node.rest.emit('request', {
            type: 'fail',
            finished: true,
            error: {
                timestamp: Date.now(),
                status: 404,
                error: 'Not Found',
                message: 'Session not found',
                path: '/v4/sessions/sess-2/players/guild-1',
            },
            prepared: { url: 'http://127.0.0.1:2333', init: {} },
            response: new Response(null, { status: 404 }),
            took: 5,
        });
        expect(invalidateSpy).toHaveBeenCalledWith('sess-2');
        expect(node.ws.session).toBeNull();
    });
});
