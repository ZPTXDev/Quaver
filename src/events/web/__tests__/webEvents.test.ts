import { data } from '#src/lib/data';
import { QuaverGuild } from '#src/lib/guild';
import { PlayerResponse, QuaverPlayer } from '#src/lib/music';
import { Collection, PermissionsBitField } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';

const mockState = vi.hoisted(() => ({
    client: null as any,
    searchTracks: vi.fn(),
    getRequesterStatus: vi.fn(),
}));

vi.mock('#src/main', () => ({
    get client() {
        return mockState.client;
    },
}));

vi.mock('#src/lib/util', async (importOriginal) => {
    const actual = (await importOriginal()) as Record<string, unknown>;
    return {
        ...actual,
        version: { version: '8.0.0-next.149', official: true },
        searchTracks: (...args: unknown[]) => mockState.searchTracks(...args),
        getRequesterStatus: (...args: unknown[]) =>
            mockState.getRequesterStatus(...args),
    };
});

import fetchguildsEvent from '../fetchguilds';
import requestEvent from '../request';
import searchEvent from '../search';
import updateEvent, { Response, UpdateItemType } from '../update';
import versionEvent from '../version';
import { RequesterStatus } from '#src/lib/util';

function makeTrack(id: string, requesterId = 'u-1'): any {
    return {
        id,
        requesterId,
        info: {
            title: `Song ${id}`,
            author: `Artist ${id}`,
            uri: `https://example.com/${id}`,
            artworkUrl: `https://cdn.example.com/${id}.jpg`,
            length: 180_000,
            isStream: false,
            sourceName: 'youtube',
        },
        pluginInfo: { albumName: `Album ${id}` },
    };
}

describe('web socket events (search, request, update, version)', () => {
    let guild: any;
    let player: any;
    let member: any;
    let voiceChannel: any;
    let sendWebUpdate: ReturnType<typeof vi.fn>;
    let destroyPlayer: ReturnType<typeof vi.fn>;
    let prevWebEnabled: boolean;

    beforeEach(() => {
        vi.clearAllMocks();
        prevWebEnabled = testSettings.features.web.enabled;
        testSettings.features.web.enabled = true;
        sendWebUpdate = vi.fn();
        destroyPlayer = vi.fn(async () => true);

        voiceChannel = {
            id: 'vc-1',
            name: 'Voice 1',
            type: 2,
            members: new Collection([
                ['u-1', { user: { bot: false } }],
                ['bot-1', { user: { bot: true } }],
            ]),
        };

        member = {
            id: 'u-1',
            guild: { id: 'g-1' },
            roles: { cache: new Collection() },
            permissions: new PermissionsBitField([
                PermissionsBitField.Flags.ManageGuild,
            ]),
            voice: {
                channelId: 'vc-1',
                channel: voiceChannel,
            },
        };

        guild = {
            id: 'g-1',
            channels: {
                cache: new Collection([['vc-1', voiceChannel]]),
            },
            members: {
                cache: new Collection([['u-1', member]]),
                me: { voice: { channelId: 'vc-1', channel: voiceChannel } },
                fetch: vi.fn(async () => member),
            },
            settings: {
                get: vi.fn(async (key: string) =>
                    key === 'showartist' ? true : false,
                ),
                set: vi.fn(async () => true),
            },
            features: {
                checkWhitelisted: vi.fn(async () => 2),
                isFeatureActive: vi.fn(async () => false),
            },
            sendWebUpdate,
        };

        player = {
            guild,
            volume: 80,
            paused: false,
            playing: true,
            restartReady: false,
            position: 12_000,
            timeout: { standard: null, pause: null, end: 0, pausedAlone: false },
            voice: {
                channelId: 'vc-1',
                connected: true,
                disconnect: vi.fn(),
            },
            sessionLogs: [],
            memory: {
                shuffle: false,
                alternate: false,
                bassboost: false,
                nightcore: false,
                skip: undefined,
                isAdPlaying: false,
                preAdPlaytimeMs: undefined,
                adPlaytimeMs: 0,
                originalQueue: undefined,
                shuffledQueue: undefined,
            },
            queue: {
                current: makeTrack('curr', 'u-1'),
                tracks: [makeTrack('q1', 'u-1'), makeTrack('q2', 'u-2')],
                loop: { type: 0 },
                clear: vi.fn(function (this: any) {
                    this.tracks = [];
                }),
                channel: {
                    id: 'tc-1',
                    name: 'music',
                    client: { user: { id: 'bot-1' } },
                    permissionsFor: (m: any) => m.permissions,
                },
            },
            skipToQueuedTrack: vi.fn(async () => PlayerResponse.Success),
            moveQueuedTrack: vi.fn(async () => PlayerResponse.Success),
            clearQueue: vi.fn(async () => PlayerResponse.Success),
            disconnect: vi.fn(async () => PlayerResponse.Success),
            skipCurrentTrack: vi.fn(async () => PlayerResponse.Success),
            logSessionEvent: vi.fn(),
            decorateQueue: vi.fn(() => player.queue.tracks),
        };
        Object.setPrototypeOf(player, QuaverPlayer.prototype);

        vi.spyOn(QuaverGuild, 'wrap').mockResolvedValue(guild);
        mockState.getRequesterStatus.mockResolvedValue(
            RequesterStatus.Requester,
        );
        mockState.client = {
            user: { id: 'bot-1', tag: 'Quaver#0' },
            guilds: { cache: new Collection([['g-1', guild]]) },
            users: { cache: new Collection() },
            connectionHealth: { updateMediaEndpoint: vi.fn() },
            io: {
                to: vi.fn(() => ({ emit: sendWebUpdate })),
            },
            music: {
                players: {
                    fetch: vi.fn(async () => player),
                    destroy: destroyPlayer,
                },
            },
        };
        guild.client = mockState.client;
        player.client = mockState.client;

        data.guild = {
            get: vi.fn(async (_gid: string, key: string) =>
                key === 'settings.showartist' ? true : false,
            ),
            set: vi.fn(async () => true),
            unset: vi.fn(async () => true),
        } as any;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        testSettings.features.web.enabled = prevWebEnabled;
    });

    it('searches tracks and playlists safely via web search event with membership and rate limits', async () => {
        const cb = vi.fn();
        // Missing user or guild membership rejected
        await searchEvent.execute({ guilds: [] } as any, cb, 'g-1', 'daft punk');
        expect(cb).toHaveBeenCalledWith({ status: 'error-auth' });

        // Cached socket.guilds without active Discord guild membership rejected
        cb.mockClear();
        guild.members.cache.clear();
        guild.members.fetch.mockRejectedValueOnce(new Error('Unknown Member'));
        await searchEvent.execute(
            { guilds: [{ id: 'g-1' }], user: { id: 'u-former' } } as any,
            cb,
            'g-1',
            'daft punk',
        );
        expect(cb).toHaveBeenCalledWith({ status: 'error-auth' });

        // Restore member cache
        guild.members.cache.set('u-1', member);
        const authedSocket = {
            guilds: [{ id: 'g-1' }],
            user: { id: 'u-1', username: 'Max' },
        } as any;

        cb.mockClear();
        await searchEvent.execute(authedSocket, cb, 'g-1', '   ');
        expect(cb).toHaveBeenCalledWith({ status: 'error-no-results' });

        cb.mockClear();
        mockState.searchTracks.mockResolvedValueOnce({
            loadType: 'search',
            data: [
                {
                    info: {
                        title: 'Get Lucky',
                        author: 'Daft Punk',
                        uri: 'https://example.com/lucky',
                        artworkUrl: 'https://img.example.com/lucky.jpg',
                        length: 248000,
                        isStream: false,
                        sourceName: 'youtube',
                    },
                    pluginInfo: { albumName: 'RAM' },
                },
            ],
        });
        await searchEvent.execute(authedSocket, cb, 'g-1', 'Get Lucky');
        expect(cb).toHaveBeenCalledWith({
            status: 'success',
            loadType: 'search',
            tracks: [
                {
                    title: 'Get Lucky',
                    author: 'Daft Punk',
                    uri: 'https://example.com/lucky',
                    artworkUrl: 'https://img.example.com/lucky.jpg',
                    length: 248000,
                    isStream: false,
                    sourceName: 'youtube',
                    albumName: 'RAM',
                },
            ],
        });

        cb.mockClear();
        mockState.searchTracks.mockResolvedValueOnce({
            loadType: 'playlist',
            data: {
                info: { name: 'Chill Mix' },
                tracks: Array.from({ length: 12 }, (_, idx) => ({
                    info: {
                        title: `Track ${idx}`,
                        author: 'Artist',
                        uri: `https://example.com/${idx}`,
                        artworkUrl: null,
                        length: 120000,
                        isStream: false,
                        sourceName: 'spotify',
                    },
                })),
            },
        });
        await searchEvent.execute(
            authedSocket,
            cb,
            'g-1',
            'https://open.spotify.com/playlist/123',
        );
        expect(cb).toHaveBeenCalledWith(
            expect.objectContaining({
                status: 'success',
                loadType: 'playlist',
                playlistInfo: { name: 'Chill Mix', trackCount: 12 },
            }),
        );
        expect(cb.mock.calls[0][0].tracks).toHaveLength(10);

        // Enforce per-socket concurrent search limit (max 2 in-flight)
        const burstSocket = {
            guilds: [{ id: 'g-1' }],
            user: { id: 'u-1', username: 'Max' },
        } as any;
        let releaseSearch!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseSearch = resolve;
        });
        mockState.searchTracks.mockImplementation(async () => {
            await gate;
            return { loadType: 'empty', data: [] };
        });
        const cb1 = vi.fn();
        const cb2 = vi.fn();
        const cb3 = vi.fn();
        const p1 = searchEvent.execute(burstSocket, cb1, 'g-1', 'q1');
        const p2 = searchEvent.execute(burstSocket, cb2, 'g-1', 'q2');
        await searchEvent.execute(burstSocket, cb3, 'g-1', 'q3');
        expect(cb3).toHaveBeenCalledWith({ status: 'error-generic' });
        releaseSearch();
        await Promise.all([p1, p2]);
    });

    it('returns version, official flag, and capabilities from web version event', async () => {
        const cb = vi.fn();
        await versionEvent.execute({} as any, cb);
        expect(cb).toHaveBeenCalledWith({
            status: 'success',
            version: '8.0.0-next.149',
            official: true,
            capabilities: ['search', 'skipto', 'move', 'clear', 'disconnect'],
        });
    });

    it('returns dashboard capabilities from web request event', async () => {
        const cb = vi.fn();
        await requestEvent.execute(
            { guilds: [{ id: 'g-1' }] } as any,
            cb,
            'g-1',
            'player',
        );
        expect(cb).toHaveBeenCalledWith(
            expect.objectContaining({
                status: 'success',
                capabilities: ['search', 'skipto', 'move', 'clear', 'disconnect'],
            }),
        );
    });

    it('reports userInVoiceWithBot and userVoiceInstanceId from fetchguilds when user shares voice with Quaver', async () => {
        guild.voiceStates = {
            cache: new Collection([['u-1', { channelId: 'vc-1' }]]),
        };
        mockState.client.music.players.cache = new Collection([['g-1', player]]);
        const cb = vi.fn();
        await fetchguildsEvent.execute(
            {
                guilds: [{ id: 'g-1', name: 'Guild 1' }],
                user: { id: 'u-1', username: 'Max' },
            } as any,
            cb,
        );
        expect(cb).toHaveBeenCalledWith(
            expect.objectContaining({
                status: 'success',
                guilds: [
                    expect.objectContaining({
                        id: 'g-1',
                        userInVoiceWithBot: true,
                        userVoiceInstanceId: 'main',
                    }),
                ],
            }),
        );
    });

    it('handles skipto, move, clear, and disconnect web update actions with permissions and conflict checks', async () => {
        const socket = {
            guilds: [{ id: 'g-1' }],
            user: { id: 'u-1', username: 'Max' },
        } as any;

        const cb = vi.fn();
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.SkipTo,
            value: 1,
        });
        expect(player.skipToQueuedTrack).toHaveBeenCalledWith(
            2,
            { id: 'u-1', tag: 'Max' },
            true,
            expect.objectContaining({
                expectedCurrentTrackId: 'curr',
                expectedTargetTrackId: 'q2',
                prewrappedGuild: guild,
            }),
        );
        expect(cb).toHaveBeenCalledWith({ status: Response.Success });

        cb.mockClear();
        player.moveQueuedTrack.mockResolvedValueOnce(
            PlayerResponse.FeatureConflict,
        );
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Move,
            value: { from: 1, to: 0 },
        });
        expect(cb).toHaveBeenCalledWith({
            status: Response.FeatureConflictError,
        });

        cb.mockClear();
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Move,
            value: { from: 1, to: 0 },
        });
        expect(player.moveQueuedTrack).toHaveBeenLastCalledWith(
            2,
            1,
            { id: 'u-1', tag: 'Max' },
            true,
            expect.objectContaining({
                expectedTrackId: 'q2',
                prewrappedGuild: guild,
            }),
        );
        expect(cb).toHaveBeenCalledWith({ status: Response.Success });

        // Clear 'mine' removes only caller's tracks
        cb.mockClear();
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Clear,
            value: 'mine',
        });
        expect(player.queue.tracks.map((t: any) => t.id)).toEqual(['q2']);
        expect(sendWebUpdate).toHaveBeenCalledWith(
            'queueUpdate',
            player.queue.tracks,
        );
        expect(cb).toHaveBeenCalledWith({ status: Response.Success });

        // Non-manager cannot clear another user's track from queue
        cb.mockClear();
        member.permissions = new PermissionsBitField([]);
        player.clearQueue.mockImplementationOnce(
            QuaverPlayer.prototype.clearQueue.bind(player),
        );
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Clear,
        });
        expect(cb).toHaveBeenCalledWith({
            status: Response.AuthenticationError,
        });
        expect(player.queue.tracks.map((t: any) => t.id)).toEqual(['q2']);

        // Non-manager cannot disconnect when other humans are in voice
        cb.mockClear();
        voiceChannel.members = new Collection([
            ['u-1', { user: { bot: false } }],
            ['u-2', { user: { bot: false } }],
        ]);
        player.disconnect.mockImplementationOnce(
            QuaverPlayer.prototype.disconnect.bind(player),
        );
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Disconnect,
        });
        expect(cb).toHaveBeenCalledWith({
            status: Response.AuthenticationError,
        });
        expect(destroyPlayer).not.toHaveBeenCalled();

        // Manager disconnect with Stay conflict returns FeatureConflictError
        cb.mockClear();
        member.permissions = new PermissionsBitField([
            PermissionsBitField.Flags.ManageGuild,
        ]);
        player.disconnect.mockResolvedValueOnce(PlayerResponse.FeatureConflict);
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Disconnect,
        });
        expect(cb).toHaveBeenCalledWith({
            status: Response.FeatureConflictError,
        });

        // Successful disconnect with active ad restores preAdPlaytimeMs BEFORE destroying player
        cb.mockClear();
        const callOrder: string[] = [];
        (data.guild.set as ReturnType<typeof vi.fn>).mockImplementationOnce(
            async () => {
                callOrder.push('setAdPlaytime');
                return true;
            },
        );
        destroyPlayer.mockImplementationOnce(async () => {
            callOrder.push('destroyPlayer');
            return true;
        });
        player.memory.isAdPlaying = true;
        player.memory.preAdPlaytimeMs = 42_000;
        player.disconnect.mockImplementationOnce(
            QuaverPlayer.prototype.disconnect.bind(player),
        );
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Disconnect,
        });
        expect(cb).toHaveBeenCalledWith({ status: Response.Success });
        expect(data.guild.set).toHaveBeenCalledWith(
            'g-1',
            'ads.playtimeMs',
            42_000,
        );
        expect(callOrder).toEqual(['setAdPlaytime', 'destroyPlayer']);
    });

    it('prevents TOCTOU race when clear("mine") runs while Move member fetch is pending', async () => {
        const trackA = makeTrack('A', 'u-1');
        const trackB = makeTrack('B', 'u-2');
        const trackC = makeTrack('C', 'u-2');
        player.queue.tracks = [trackA, trackB, trackC];
        player.findQueuedTrackIndex = (
            QuaverPlayer.prototype as any
        ).findQueuedTrackIndex;
        player.moveQueuedTrack = QuaverPlayer.prototype.moveQueuedTrack.bind(
            player,
        );

        member.permissions = new PermissionsBitField([]);
        mockState.getRequesterStatus.mockImplementation(async (track: any) =>
            track?.requesterId === 'u-1'
                ? RequesterStatus.Requester
                : RequesterStatus.NotRequester,
        );

        let releaseMoveFetch!: () => void;
        const moveFetchGate = new Promise<void>((resolve) => {
            releaseMoveFetch = resolve;
        });
        let fetchCount = 0;
        guild.members.fetch.mockImplementation(async () => {
            fetchCount += 1;
            // Call 1: channel check for Move; Call 2: handleMoveUpdate member fetch
            if (fetchCount === 2) {
                await moveFetchGate;
            }
            return member;
        });

        const socket = {
            guilds: [{ id: 'g-1' }],
            user: { id: 'u-1', username: 'Max' },
        } as any;

        const moveCb = vi.fn();
        const clearCb = vi.fn();

        const movePromise = updateEvent.execute(socket, moveCb, 'g-1', {
            type: UpdateItemType.Move,
            value: { from: 0, to: 1 },
        });

        // Allow Move to reach the paused member fetch
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Concurrently clear('mine') removes track A while Move's member fetch is pending
        await updateEvent.execute(socket, clearCb, 'g-1', {
            type: UpdateItemType.Clear,
            value: 'mine',
        });
        expect(clearCb).toHaveBeenCalledWith({ status: Response.Success });
        expect(player.queue.tracks.map((t: any) => t.id)).toEqual(['B', 'C']);

        // Resume Move — authorized track A is gone, so B and C must keep their exact positions
        releaseMoveFetch();
        await movePromise;

        expect(moveCb).toHaveBeenCalledWith({ status: Response.GenericError });
        expect(player.queue.tracks.map((t: any) => t.id)).toEqual(['B', 'C']);
    });

    it('enforces atomic guards on Clear, SkipTo (including rollback), and Disconnect TOCTOU/persistence failures', async () => {
        Object.assign(player, {
            findQueuedTrackIndex: (QuaverPlayer.prototype as any)
                .findQueuedTrackIndex,
            matchesCurrentTrack: (QuaverPlayer.prototype as any)
                .matchesCurrentTrack,
            rollbackSkipToReorder: (QuaverPlayer.prototype as any)
                .rollbackSkipToReorder,
            isUserAloneInVoiceChannel: (QuaverPlayer.prototype as any)
                .isUserAloneInVoiceChannel,
            persistPreAdPlaytime: (QuaverPlayer.prototype as any)
                .persistPreAdPlaytime,
            clearQueue: QuaverPlayer.prototype.clearQueue.bind(player),
            skipToQueuedTrack:
                QuaverPlayer.prototype.skipToQueuedTrack.bind(player),
            disconnect: QuaverPlayer.prototype.disconnect.bind(player),
        });

        const socket = {
            guilds: [{ id: 'g-1' }],
            user: { id: 'u-1', username: 'Max' },
        } as any;
        member.permissions = new PermissionsBitField([]);

        // 1. Clear('all') TOCTOU: another user's track arrives before clearQueue mutates
        player.queue.tracks = [makeTrack('mine-1', 'u-1')];
        // First fetch is the voice channel check; second is inside handleClearUpdate
        guild.members.fetch.mockImplementationOnce(async () => member);
        guild.members.fetch.mockImplementationOnce(async () => {
            player.queue.tracks.push(makeTrack('other-1', 'u-2'));
            return member;
        });
        const clearCb = vi.fn();
        await updateEvent.execute(socket, clearCb, 'g-1', {
            type: UpdateItemType.Clear,
        });
        expect(clearCb).toHaveBeenCalledWith({
            status: Response.AuthenticationError,
        });
        expect(player.queue.tracks.map((t: any) => t.id)).toEqual([
            'mine-1',
            'other-1',
        ]);

        // 2. SkipTo TOCTOU: current track advances while awaiting settings -> rejected
        const curr1 = makeTrack('curr-1', 'u-1');
        const curr2 = makeTrack('curr-2', 'u-2');
        player.queue.current = curr1;
        player.queue.tracks = [makeTrack('t1', 'u-1'), makeTrack('t2', 'u-2')];
        guild.settings.get.mockImplementationOnce(async () => {
            player.queue.current = curr2;
            return true;
        });
        const skipToAuthCb = vi.fn();
        await updateEvent.execute(socket, skipToAuthCb, 'g-1', {
            type: UpdateItemType.SkipTo,
            value: 1,
        });
        expect(skipToAuthCb).toHaveBeenCalledWith({
            status: Response.AuthenticationError,
        });
        expect(player.queue.tracks.map((t: any) => t.id)).toEqual(['t1', 't2']);

        // 3. SkipTo rollback: if skipCurrentTrack fails after reorder, queue order is restored
        player.queue.current = curr1;
        player.queue.tracks = [makeTrack('t1', 'u-1'), makeTrack('t2', 'u-2')];
        player.skipCurrentTrack.mockResolvedValueOnce(
            PlayerResponse.PlayerIdle,
        );
        const skipToFailCb = vi.fn();
        await updateEvent.execute(socket, skipToFailCb, 'g-1', {
            type: UpdateItemType.SkipTo,
            value: 1,
        });
        expect(skipToFailCb).toHaveBeenCalledWith({
            status: Response.GenericError,
        });
        expect(player.queue.tracks.map((t: any) => t.id)).toEqual(['t1', 't2']);

        // 4. Disconnect TOCTOU: another user joins during Stay check -> rejected before teardown
        voiceChannel.members = new Collection([
            ['u-1', { user: { bot: false } }],
            ['bot-1', { user: { bot: true } }],
        ]);
        guild.settings.get.mockImplementationOnce(async () => {
            voiceChannel.members.set('u-2', { user: { bot: false } });
            return false;
        });
        const discRaceCb = vi.fn();
        await updateEvent.execute(socket, discRaceCb, 'g-1', {
            type: UpdateItemType.Disconnect,
        });
        expect(discRaceCb).toHaveBeenCalledWith({
            status: Response.AuthenticationError,
        });
        expect(destroyPlayer).not.toHaveBeenCalled();

        // 5. Disconnect pre-ad persistence failure aborts teardown cleanly
        voiceChannel.members = new Collection([
            ['u-1', { user: { bot: false } }],
            ['bot-1', { user: { bot: true } }],
        ]);
        player.memory.isAdPlaying = true;
        player.memory.preAdPlaytimeMs = 99_000;
        (data.guild.set as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
            false,
        );
        const discPersistFailCb = vi.fn();
        await updateEvent.execute(socket, discPersistFailCb, 'g-1', {
            type: UpdateItemType.Disconnect,
        });
        expect(discPersistFailCb).toHaveBeenCalledWith({
            status: Response.GenericError,
        });
        expect(destroyPlayer).not.toHaveBeenCalled();
        expect(sendWebUpdate).not.toHaveBeenCalledWith('playerDisconnect');
    });
});
