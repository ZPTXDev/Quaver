import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { MessageOptionsBuilderType } from '#src/lib/ReplyHandler';
import { setUpdateHandler } from '#src/lib/state';
import type { QuaverSong } from '#src/lib/util';
import { Collection, PermissionsBitField } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import { LavalinkWSClientState } from '../lavalink';
import { QuaverCluster } from '../QuaverCluster';
import { QuaverNode } from '../QuaverNode';
import type { QuaverPlayerManager } from '../QuaverPlayerManager';
import { LoopType } from '../QuaverQueue';
import { PlayerResponse } from '../types';

function makeTrack(id: string): QuaverSong {
    return {
        encoded: `encoded-${id}`,
        info: {
            identifier: id,
            isSeekable: true,
            author: 'Artist',
            length: 120_000,
            isStream: false,
            position: 0,
            title: `Song ${id}`,
            uri: `https://example.com/${id}`,
            artworkUrl: null,
            isrc: null,
            sourceName: 'youtube',
        },
        pluginInfo: {},
        userData: { quaverId: id },
        requesterId: 'u-1',
        id,
    } as QuaverSong;
}

function makeMockSession(
    nodeHost: string,
    updateImpl?: (body: Record<string, unknown>) => Promise<any>,
): any {
    const state = {
        track: null as QuaverSong | null,
        volume: 100,
        paused: false,
        filters: {} as Record<string, unknown>,
        voice: {
            token: 'vtok',
            endpoint: 'sin.discord.media:443',
            sessionId: 'vs-1',
            channelId: 'vc-1',
        },
    };
    const updateFn = vi.fn(
        updateImpl ??
            (async (body: Record<string, unknown>) => {
                if (body.track && typeof body.track === 'object') {
                    const t = body.track as { encoded?: string | null };
                    state.track = t.encoded ? makeTrack('restored') : null;
                }
                if (typeof body.volume === 'number') {
                    state.volume = body.volume;
                }
                if (typeof body.paused === 'boolean') {
                    state.paused = body.paused;
                }
                if (body.filters && typeof body.filters === 'object') {
                    state.filters = body.filters as Record<string, unknown>;
                }
                if (body.voice && typeof body.voice === 'object') {
                    state.voice = body.voice as typeof state.voice;
                }
                return {
                    guildId: 'g-1',
                    track: state.track,
                    volume: state.volume,
                    paused: state.paused,
                    state: { time: Date.now(), position: 0, connected: true, ping: 10 },
                    voice: state.voice,
                    filters: state.filters,
                };
            }),
    );
    return {
        id: `sess-${nodeHost}`,
        player: vi.fn(() => ({
            fetch: vi.fn(),
            fetchOrNull: vi.fn(async () => ({
                guildId: 'g-1',
                track: makeTrack('fetched'),
                volume: 85,
                paused: false,
                state: { time: Date.now(), position: 4000, connected: true, ping: 12 },
                voice: {
                    token: 'vtok',
                    endpoint: 'sin.discord.media:443',
                    sessionId: 'vs-1',
                    channelId: 'vc-1',
                },
                filters: {},
            })),
            update: updateFn,
            delete: vi.fn(async () => undefined),
            remove: vi.fn(async () => true),
        })),
        players: vi.fn(async () => []),
        update: vi.fn(async () => ({ resuming: true, timeout: 60 })),
    };
}

function makeMockClientAndGuild(guildId = 'g-1', rtcRegion: string | null = 'singapore'): {
    client: any;
    guild: any;
    sendMock: ReturnType<typeof vi.fn>;
} {
    const sendMock = vi.fn(async () => ({ id: 'm-1' }));
    const perms = new PermissionsBitField([
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.SendMessages,
    ]);
    const tc: any = {
        id: 'tc-1',
        permissionsFor: () => ({
            has: (r: PermissionsBitField): boolean => perms.has(r),
        }),
        send: sendMock,
    };
    const vc: any = { id: 'vc-1', rtcRegion };
    const client: any = {
        user: { id: 'bot-1', tag: 'Quaver#0001' },
        users: { cache: new Collection() },
        guilds: { cache: new Collection() },
        io: null,
        connectionHealth: { updateMediaEndpoint: vi.fn() },
    };
    const guild: any = {
        id: guildId,
        name: 'Cluster Guild',
        client,
        channels: {
            cache: new Collection([
                ['tc-1', tc],
                ['vc-1', vc],
            ]),
            fetch: vi.fn(async (id: string) => (id === 'tc-1' ? tc : null)),
        },
        members: {
            me: {
                isCommunicationDisabled: () => false,
                voice: { channelId: 'vc-1', channel: vc },
            },
        },
    };
    client.guilds.cache.set(guildId, guild);
    return { client, guild, sendMock };
}

function setNodeReady(
    node: QuaverNode,
    session: any,
    stats?: { players: number; lavalinkLoad: number },
): void {
    Object.defineProperty(node.ws, 'active', { value: true, configurable: true });
    node.ws.state = LavalinkWSClientState.Ready;
    node.ws.session = session;
    node.ws.stats = stats
        ? {
              players: stats.players,
              playingPlayers: stats.players,
              uptime: 1000,
              memory: { free: 100, used: 10, allocated: 200, reservable: 512 },
              cpu: { cores: 4, systemLoad: 0.1, lavalinkLoad: stats.lavalinkLoad },
              frameStats: { sent: 100, nulled: 0, deficit: 0 },
          }
        : null;
}

describe('QuaverNode, QuaverPlayerManager, ClusterPlayerManager, and QuaverCluster', () => {
    const clusters: QuaverCluster[] = [];

    beforeEach(() => {
        const col = new Collection<string, unknown>();
        col.set('en', {
            MISC: { NONE: 'None' },
            MUSIC: {
                NODE_MIGRATION: 'Switched audio server cleanly.',
            },
        });
        setLocales(col);
        setUpdateHandler({ restartInProgress: false } as any);
        data.guild = {
            get: vi.fn(async () => undefined),
            set: vi.fn(async () => true),
            unset: vi.fn(async () => true),
        } as any;
    });

    afterEach(() => {
        while (clusters.length > 0) {
            clusters.pop()!.disconnect();
        }
        setUpdateHandler(null as any);
        vi.useRealTimers();
        vi.restoreAllMocks();
        data.guild = null as any;
    });

    it('supports QuaverNode and QuaverPlayerManager creation, createFromJSON (resumed & fresh), and fetch', async () => {
        const { client, guild } = makeMockClientAndGuild();
        const node = new QuaverNode(
            {
                info: { host: '127.0.0.1', port: 2333, auth: 'pw' },
                discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
            },
            client,
        );
        const session = makeMockSession('node-1');
        setNodeReady(node, session);

        const manager = node.players as QuaverPlayerManager;
        expect(manager.getNodeIdForGuild('g-1')).toBeNull();

        const created = manager.create(guild);
        expect(manager.create(guild)).toBe(created);
        expect(manager.resolve('g-1')).toBe(created);

        const track = makeTrack('t-1');
        const snapshot = {
            version: 1,
            guildId: 'g-1',
            voiceChannelId: 'vc-1',
            textChannelId: 'tc-1',
            volume: 70,
            playing: true,
            paused: true,
            position: 5000,
            loop: LoopType.Queue,
            queue: { current: track, tracks: [track] },
            effects: { bassboost: true, nightcore: false },
            memory: { shuffle: true, alternate: false, isAdPlaying: false },
            sessionLogs: [],
        };

        await expect(
            manager.createFromJSON(guild, { ...snapshot, version: 2 } as any),
        ).rejects.toThrow('Unsupported QuaverPlayerJSON version: 2');

        manager.cache.clear();
        const restoredFresh = await manager.createFromJSON(guild, snapshot, false);
        expect(restoredFresh.memory.bassboost).toBe(true);
        expect(restoredFresh.volume).toBe(70);
        expect(restoredFresh.paused).toBe(true);

        manager.cache.clear();
        const restoredResumed = await manager.createFromJSON(guild, snapshot, true);
        expect(restoredResumed.effects.has('bassboost')).toBe(true);

        expect(await manager.fetch('g-1')).toBe(restoredResumed);

        const origPlayerFn = manager.node.ws.session!.player;
        manager.cache.clear();
        manager.node.ws.session!.player = vi.fn((guildId: string) => ({
            ...origPlayerFn(guildId),
            fetchOrNull: vi.fn(async () => null),
        })) as any;
        try {
            const fallbackFresh = await manager.createFromJSON(
                guild,
                snapshot,
                true,
            );
            expect(fallbackFresh.restoredFromResumedSession).toBe(false);
            expect(fallbackFresh.memory.bassboost).toBe(true);
        } finally {
            manager.node.ws.session!.player = origPlayerFn;
        }

        manager.cache.clear();
        const failingGuild = {
            ...guild,
            channels: {
                cache: new Collection(),
                fetch: vi.fn(async () => {
                    throw new Error('Channel fetch failed');
                }),
            },
        };
        await expect(
            manager.createFromJSON(failingGuild, snapshot, false),
        ).rejects.toThrow('Channel fetch failed');
        expect(manager.cache.has('g-1')).toBe(false);

        manager.cache.set('g-1', restoredResumed);
        session.players.mockResolvedValueOnce([
            {
                guildId: 'g-1',
                track: null,
                volume: 100,
                paused: false,
                state: { time: 1, position: 0, connected: true, ping: 1 },
                voice: { token: 't', endpoint: 'e', sessionId: 's', channelId: 'c' },
                filters: {},
            },
        ]);
        expect(await manager.fetch(true)).toHaveLength(1);
    });

    it('preserves the previous volume across restore so unmuting restores it', async () => {
        const { client, guild } = makeMockClientAndGuild();
        const node = new QuaverNode(
            {
                info: { host: '127.0.0.1', port: 2333, auth: 'pw' },
                discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
            },
            client,
        );
        setNodeReady(node, makeMockSession('node-1'));

        const manager = node.players as QuaverPlayerManager;
        const track = makeTrack('t-1');
        const snapshot = {
            version: 1,
            guildId: 'g-1',
            voiceChannelId: 'vc-1',
            textChannelId: 'tc-1',
            volume: 0,
            playing: true,
            paused: false,
            position: 5000,
            loop: LoopType.None,
            queue: { current: track, tracks: [track] },
            effects: { bassboost: false, nightcore: false },
            memory: {
                shuffle: false,
                alternate: false,
                isAdPlaying: false,
                previousVolume: 75,
            },
            sessionLogs: [],
        };

        const restored = await manager.createFromJSON(guild, snapshot as any, false);
        expect(restored.volume).toBe(0);
        expect(restored.memory.previousVolume).toBe(75);

        expect(await restored.unmute()).toBe(PlayerResponse.Success);
        expect(restored.volume).toBe(75);
        expect(restored.memory.previousVolume).toBeUndefined();
    });

    it('routes players by region, affinity/exploration, and penalty load balancing', async () => {
        vi.useFakeTimers();
        testSettings.regionAffinity = {
            enabled: true,
            maxPingMs: 50,
            refreshSeconds: 30,
            staleAfterMs: 300_000,
            explorationRate: 0.2,
        };
        const regionAffinity = {
            getAllNodes: vi.fn(async () => [
                {
                    nodeId: 'sin-1:2333',
                    regionPrefix: 'c-sin',
                    data: { regionPrefix: 'c-sin', avgPing: 15, lastUpdated: Date.now() },
                },
            ]),
            pruneStaleEntries: vi.fn(async () => undefined),
        };
        const { client, guild } = makeMockClientAndGuild('g-route', 'singapore');
        const cluster = new QuaverCluster(
            {
                nodes: [
                    { info: { host: 'sin-1', port: 2333, auth: 'pw' }, region: 'singapore' },
                    { info: { host: 'sin-2', port: 2334, auth: 'pw' }, region: 'singapore' },
                    { info: { host: 'use-1', port: 2335, auth: 'pw' }, region: 'us-east' },
                ],
                discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
            },
            client,
            regionAffinity as any,
        );
        clusters.push(cluster);
        await vi.advanceTimersByTimeAsync(0);

        const sin1 = cluster.nodes.get('sin-1:2333')!;
        const sin2 = cluster.nodes.get('sin-2:2334')!;
        const use1 = cluster.nodes.get('use-1:2335')!;
        setNodeReady(sin1, makeMockSession('sin-1'), { players: 5, lavalinkLoad: 0.4 });
        setNodeReady(sin2, makeMockSession('sin-2'), { players: 1, lavalinkLoad: 0.1 });
        setNodeReady(use1, makeMockSession('use-1'), { players: 0, lavalinkLoad: 0.05 });

        expect(cluster.ready).toBe(true);
        expect(cluster.ws).toBe(sin1.ws);
        expect(cluster.rest).toBe(sin1.rest);
        expect(cluster.api).toBe(sin1.api);
        expect(cluster.hasAvailableOrRecoveringNodes()).toBe(true);

        const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99);
        expect(cluster.getNodeForRegion('singapore')).toBe(sin1);
        expect(cluster.getNodeForRegion(null, 'c-sin')).toBe(sin1);

        randomSpy.mockReturnValue(0.05);
        expect(cluster.getNodeForRegion('singapore')).toBe(sin2);

        expect(cluster.getNodeForRegion(null, null, 'use-1:2335')).toBe(sin2);

        randomSpy.mockReturnValue(0.99);
        const player = cluster.players.create(guild, 'vc-1');
        randomSpy.mockRestore();
        expect(cluster.players.has('g-route')).toBe(true);
        expect(cluster.players.resolve('g-route')).toBe(player);
        expect(cluster.players.getNodeIdForGuild('g-route')).toBe('sin-1:2333');

        await cluster.players.handleVoiceUpdate({
            guild_id: 'g-route',
            token: 'vt',
            endpoint: 'c-sin13.discord.media:443',
        });
        expect(cluster.players.getRegionPrefixForGuild('g-route')).toBe('c-sin');

        expect(await cluster.players.destroy('g-route')).toBe(true);
        expect(cluster.players.has('g-route')).toBe(false);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(regionAffinity.pruneStaleEntries).toHaveBeenCalled();
    });

    it('migrates players cleanly on node disconnect, rolls back failed transfers, handles node recovery, and emits fatal error when all nodes fail', async () => {
        const { client, guild, sendMock } = makeMockClientAndGuild('g-mig', 'singapore');
        const cluster = new QuaverCluster(
            {
                nodes: [
                    { info: { host: 'n1', port: 2333, auth: 'pw' }, region: 'singapore' },
                    { info: { host: 'n2', port: 2334, auth: 'pw' }, region: 'us-east' },
                ],
                discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
            },
            client,
        );
        clusters.push(cluster);
        const clusterErrors: Error[] = [];
        cluster.on('error', (err): void => {
            clusterErrors.push(err);
        });

        const n1 = cluster.nodes.get('n1:2333')!;
        const n2 = cluster.nodes.get('n2:2334')!;
        const sess1 = makeMockSession('n1');
        const sess2 = makeMockSession('n2');
        setNodeReady(n1, sess1, { players: 0, lavalinkLoad: 0.05 });
        setNodeReady(n2, sess2, { players: 2, lavalinkLoad: 0.2 });

        vi.spyOn(n1.api, 'info').mockRejectedValueOnce(new Error('n1 offline'));
        vi.spyOn(n2.api, 'info').mockResolvedValueOnce({
            sourceManagers: ['youtube'],
        } as any);
        expect((await cluster.fetchNodeInfo()).sourceManagers).toEqual([
            'youtube',
        ]);

        const player = cluster.players.create(guild, 'vc-1');
        player.queue.channel = guild.channels.cache.get('tc-1');
        player.queue.current = makeTrack('playing-1');
        player.playing = true;
        player.position = 25_000;
        player.voice.voiceUpdate = {
            sessionId: 'vs-1',
            event: { guild_id: 'g-mig', token: 'vtok', endpoint: 'sin.discord.media:443' },
        };

        Object.defineProperty(n1.ws, 'active', { value: false, configurable: true });
        n1.ws.state = LavalinkWSClientState.Idle;
        n1.ws.emit('disconnected', {
            code: 1006,
            reason: 'lost',
            wasClean: false,
            reconnecting: false,
        });

        await vi.waitFor((): void => {
            expect(cluster.players.getNodeIdForGuild('g-mig')).toBe('n2:2334');
            expect(sendMock).toHaveBeenCalledTimes(1);
        });
        expect(player.node).toBe(n2);
        expect(player.queue.suppressNextTrackStart).toBe(true);
        expect(sendMock.mock.calls[0][0].flags).toBeDefined();

        sess1.player().update.mockRejectedValueOnce(new Error('target 500'));
        setNodeReady(n1, sess1, { players: 0, lavalinkLoad: 0.01 });
        n2.ws.state = LavalinkWSClientState.Idle;
        Object.defineProperty(n2.ws, 'active', { value: false, configurable: true });
        await (cluster as any).migratePlayersFromNode('n2:2334', n2);
        expect(cluster.players.getNodeIdForGuild('g-mig')).toBe('n2:2334');

        n2.ws.state = LavalinkWSClientState.Ready;
        Object.defineProperty(n2.ws, 'active', { value: true, configurable: true });
        n2.ws.emit('ready', { took: 5, resumed: false });
        await vi.waitFor((): void => {
            expect(sess2.player().update).toHaveBeenCalled();
        });

        n1.ws.state = LavalinkWSClientState.Idle;
        n2.ws.state = LavalinkWSClientState.Idle;
        Object.defineProperty(n1.ws, 'active', { value: false, configurable: true });
        Object.defineProperty(n2.ws, 'active', { value: false, configurable: true });
        n2.ws.emit('disconnected', {
            code: 1006,
            reason: 'all down',
            wasClean: false,
            reconnecting: false,
        });
        expect(
            clusterErrors.some((e) =>
                e.message.includes('All Lavalink nodes are unavailable'),
            ),
        ).toBe(true);
        expect(MessageOptionsBuilderType.Warning).toBeDefined();
    });

    it('covers ClusterPlayerManager cache, lookups, fetch, create/createFromJSON, bulk/single destroy, voice updates, and cluster fallback/orphan migration', async () => {
        testSettings.regionAffinity = {
            enabled: true,
            maxPingMs: 50,
            refreshSeconds: 30,
            staleAfterMs: 300_000,
            explorationRate: 0.5,
        };
        const regionAffinity = {
            getAllNodes: vi.fn(async () => []),
            pruneStaleEntries: vi.fn(async () => undefined),
        };
        const { client, guild } = makeMockClientAndGuild('g-cpm', null);
        const cluster = new QuaverCluster(
            {
                nodes: [
                    { info: { host: 'c1', port: 2333, auth: 'pw' }, region: 'singapore' },
                    { info: { host: 'c2', port: 2334, auth: 'pw' }, region: 'us-east' },
                ],
                discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
            },
            client,
            regionAffinity as any,
        );
        clusters.push(cluster);

        const c1 = cluster.nodes.get('c1:2333')!;
        const c2 = cluster.nodes.get('c2:2334')!;
        const connectSpy1 = vi.spyOn(c1, 'connect').mockImplementation(() => undefined);
        const connectSpy2 = vi.spyOn(c2, 'connect').mockImplementation(() => undefined);
        cluster.connect({ userId: 'bot-1' });
        expect(connectSpy1).toHaveBeenCalledWith({ userId: 'bot-1' });
        expect(connectSpy2).toHaveBeenCalledWith({ userId: 'bot-1' });

        expect(cluster.ready).toBe(false);
        expect(cluster.ws).toBe(c1.ws);
        expect(cluster.rest).toBe(c1.rest);
        expect(cluster.api).toBe(c1.api);
        expect(() => cluster.players.create(guild)).toThrow(
            'No available Lavalink nodes',
        );
        await expect(
            cluster.players.createFromJSON(guild, { version: 1 } as any),
        ).rejects.toThrow('No available Lavalink nodes');

        vi.spyOn(c1.api, 'info').mockRejectedValueOnce(new Error('down1'));
        vi.spyOn(c2.api, 'info').mockRejectedValueOnce(new Error('down2'));
        await expect(cluster.fetchNodeInfo()).rejects.toThrow('down2');

        c2.ws.state = LavalinkWSClientState.Connecting;
        expect(cluster.hasAvailableOrRecoveringNodes('c1:2333')).toBe(true);
        c2.ws.state = LavalinkWSClientState.Reconnecting;
        expect(cluster.hasAvailableOrRecoveringNodes('c1:2333')).toBe(true);
        expect(cluster.hasAvailableOrRecoveringNodes('c2:2334')).toBe(false);

        const sess1 = makeMockSession('c1');
        const sess2 = makeMockSession('c2');
        setNodeReady(c1, sess1, { players: 0, lavalinkLoad: 0.05 });
        setNodeReady(c2, sess2, { players: 1, lavalinkLoad: 0.1 });

        vi.spyOn(Math, 'random').mockReturnValue(0.1);
        expect(cluster.getNodeForRegion(null, 'c-sin')).toBeDefined();
        vi.restoreAllMocks();

        const g2 = makeMockClientAndGuild('g-cpm-2', 'us-east').guild;
        const p1Direct = c1.players.create(guild);
        const p2Direct = c2.players.create(g2);
        expect(cluster.players.cache.size).toBe(2);

        cluster.players.setNodeForGuild('g-cpm', 'c2:2334');
        expect(cluster.players.getNodeIdForGuild('g-cpm')).toBe('c1:2333');
        expect(cluster.players.getNodeIdForGuild('g-none')).toBeNull();
        (cluster.players as any).pendingLookups.set('g-pend', Promise.resolve(null));
        expect(cluster.players.getNodeIdForGuild('g-pend')).toBeNull();
        (cluster.players as any).pendingLookups.delete('g-pend');

        vi.spyOn(c1.players, 'fetch').mockResolvedValueOnce([p1Direct] as any);
        vi.spyOn(c2.players, 'fetch').mockRejectedValueOnce(new Error('fetch fail'));
        expect(await cluster.players.fetch()).toHaveLength(1);
        expect(await cluster.players.fetch('g-none')).toBeUndefined();
        expect(await cluster.players.fetch('g-cpm')).toBe(p1Direct);
        vi.spyOn(c1.players, 'fetch').mockRejectedValueOnce(new Error('force fail'));
        expect(await cluster.players.fetch('g-cpm', { force: true })).toBe(p1Direct);

        expect(
            await cluster.players.handleVoiceUpdate({
                guild_id: 'g-cpm',
                token: 't',
                endpoint: null,
            }),
        ).toBe(false);
        expect(
            await cluster.players.handleVoiceUpdate({
                guild_id: 'g-none',
                user_id: 'bot-1',
                channel_id: 'vc-1',
                session_id: 's-1',
            }),
        ).toBe(false);
        vi.spyOn(c1.players, 'handleVoiceUpdate').mockRejectedValueOnce(
            new Error('voice err'),
        );
        expect(
            await cluster.players.handleVoiceUpdate({
                guild_id: 'g-cpm',
                user_id: 'bot-1',
                channel_id: 'vc-1',
                session_id: 's-1',
            }),
        ).toBe(false);

        const { BulkDestroyError } = await import('../lavalink');
        vi.spyOn(c1.players, 'destroy').mockRejectedValueOnce(
            new BulkDestroyError([new Error('partial')], 1),
        );
        vi.spyOn(c2.players, 'destroy').mockResolvedValueOnce(1 as never);
        expect(await cluster.players.destroy()).toBe(2);

        expect(await cluster.players.destroy('g-missing')).toBe(false);
        vi.spyOn(c1.players, 'destroy').mockRejectedValueOnce(new Error('del err'));
        c1.players.cache.set('g-cpm', p1Direct);
        cluster.players.setNodeForGuild('g-cpm', 'c1:2333');
        expect(await cluster.players.destroy('g-cpm')).toBe(true);

        const pOrphan = c1.players.create(guild);
        pOrphan.queue.current = makeTrack('orphan-1');
        c1.ws.state = LavalinkWSClientState.Idle;
        Object.defineProperty(c1.ws, 'active', { value: false, configurable: true });
        c2.players.cache.clear();
        c2.ws.emit('ready', { took: 5, resumed: false });
        await vi.waitFor((): void => {
            expect(c2.players.has('g-cpm')).toBe(true);
        });
        expect(pOrphan.node).toBe(c2);
        expect(p2Direct).toBeDefined();
    });

    it('fails over player to a healthy node and retries transparently on 404 Session not found', async () => {
        const { LavalinkAPIError } = await import('../lavalink');
        const { client, guild } = makeMockClientAndGuild('g-404', 'singapore');
        const cluster = new QuaverCluster(
            {
                nodes: [
                    { info: { host: 'stale-1', port: 2333, auth: 'pw' }, region: 'singapore' },
                    { info: { host: 'healthy-2', port: 2334, auth: 'pw' }, region: 'us-east' },
                ],
                discord: { userId: 'bot-1', sendGatewayCommand: vi.fn() },
            },
            client,
        );
        clusters.push(cluster);

        const n1 = cluster.nodes.get('stale-1:2333')!;
        const n2 = cluster.nodes.get('healthy-2:2334')!;
        const staleSess = makeMockSession('stale-1', async () => {
            throw new LavalinkAPIError(
                {
                    timestamp: Date.now(),
                    status: 404,
                    error: 'Not Found',
                    message: 'Session not found',
                    path: '/v4/sessions/sess-stale-1/players/g-404',
                },
                404,
            );
        });
        const origPlayerFn = staleSess.player;
        staleSess.player = vi.fn(() => ({
            ...origPlayerFn(),
            session: staleSess,
        }));
        const healthySess = makeMockSession('healthy-2');
        const origHealthyPlayerFn = healthySess.player;
        healthySess.player = vi.fn(() => ({
            ...origHealthyPlayerFn(),
            session: healthySess,
        }));

        setNodeReady(n1, staleSess, { players: 0, lavalinkLoad: 0.05 });
        setNodeReady(n2, healthySess, { players: 1, lavalinkLoad: 0.2 });

        const player = cluster.players.create(guild, 'vc-1');
        player.voice.voiceUpdate = {
            sessionId: 'vs-1',
            event: {
                guild_id: 'g-404',
                token: 'vtok',
                endpoint: 'c-sin14.discord.media:2083',
            },
        };
        expect(player.node).toBe(n1);

        await player.play('encoded-live-stream');

        expect(n1.ws.session).toBeNull();
        expect(player.node).toBe(n2);
        expect(cluster.players.getNodeIdForGuild('g-404')).toBe('healthy-2:2334');
    });
});
