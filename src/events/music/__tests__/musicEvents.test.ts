import { data } from '#src/lib/data';
import { WhitelistStatus } from '#src/lib/guild';
import { setLocales } from '#src/lib/locales';
import { LoopType } from '#src/lib/music';
import { AutoplayService } from '#src/lib/services/AutoplayService';
import { setUpdateHandler, startup } from '#src/lib/state';
import type { QuaverSong } from '#src/lib/util';
import { Collection } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggerMock, testSettings } from '../../../../vitest.setup';

const mockedMain = vi.hoisted(() => ({
    client: null as any,
}));

vi.mock('#src/main', () => ({
    get client() {
        return mockedMain.client;
    },
}));

function makeTrack(
    id: string,
    overrides: Record<string, unknown> = {},
): QuaverSong {
    const { info, ...rest } = overrides;
    const infoOverrides = (info as Record<string, unknown>) ?? {};
    return {
        encoded: `encoded-${id}`,
        ...rest,
        info: {
            identifier: id,
            isSeekable: true,
            author: `Artist ${id}`,
            length: 180_000,
            isStream: false,
            position: 0,
            title: `Track ${id}`,
            uri: `https://example.com/${id}`,
            artworkUrl: null,
            isrc: null,
            sourceName: 'youtube',
            ...infoOverrides,
        },
        pluginInfo: {},
        userData: { quaverId: id },
        requesterId: 'user-1',
        id,
    } as QuaverSong;
}

function makeEventEnv(options: {
    format?: string;
    stayEnabled?: boolean;
    autoplayEnabled?: boolean;
    humanCount?: number;
    premium?: WhitelistStatus;
} = {}): {
    client: any;
    guild: any;
    player: any;
    queue: any;
    settingsMap: Map<string, unknown>;
} {
    const vcMembers = new Collection<string, any>();
    vcMembers.set('bot-1', { user: { id: 'bot-1', bot: true } });
    for (let i = 0; i < (options.humanCount ?? 1); i++) {
        vcMembers.set(`u-${i}`, { user: { id: `u-${i}`, bot: false } });
    }
    const voiceChannel: any = {
        id: 'vc-1',
        members: vcMembers,
    };
    const textChannel: any = { id: 'tc-1' };

    const client: any = {
        user: {
            id: 'bot-1',
            displayAvatarURL: () => 'https://example.com/bot.png',
        },
        guilds: { cache: new Collection() },
        music: {
            ws: { session: { id: 'sess-1' } },
            players: {
                create: vi.fn(),
                createFromJSON: vi.fn(),
                fetch: vi.fn(),
            },
            api: {
                loadTracks: vi.fn(),
            },
        },
        io: {
            to: vi.fn(() => ({ emit: vi.fn() })),
        },
    };

    const guild: any = {
        id: 'g-1',
        client,
        channels: {
            cache: new Collection([
                ['vc-1', voiceChannel],
                ['tc-1', textChannel],
            ]),
            fetch: vi.fn(async (id: string) =>
                id === 'tc-1'
                    ? textChannel
                    : id === 'vc-1'
                      ? voiceChannel
                      : null,
            ),
        },
        members: { me: { voice: { channelId: 'vc-1' } } },
    };
    client.guilds.cache.set('g-1', guild);

    const settingsMap = new Map<string, unknown>([
        ['format', options.format ?? 'simple'],
        ['stay.enabled', options.stayEnabled ?? false],
        ['autoplay', options.autoplayEnabled ?? false],
        ['showartist', true],
        ['controls', true],
        ['notifyin247', true],
        ['autolyrics', false],
    ]);

    data.guild = {
        get: vi.fn(async (_gid: string, key: string) => {
            if (key.startsWith('settings.')) {
                return settingsMap.get(key.slice('settings.'.length));
            }
            if (key.endsWith('.whitelisted')) {
                return options.premium ?? WhitelistStatus.Permanent;
            }
            return settingsMap.get(key);
        }),
        set: vi.fn(async (_gid: string, key: string, val: unknown) => {
            settingsMap.set(key, val);
            return true;
        }),
        unset: vi.fn(async () => true),
        instance: {
            iterator: vi.fn(() => ({
                next: async () => ({ done: true, value: undefined }),
                [Symbol.asyncIterator]() {
                    return this;
                },
            })),
        },
    } as any;

    const queue: any = {
        player: null as any,
        current: makeTrack('t1'),
        last: null as QuaverSong | null,
        tracks: [] as QuaverSong[],
        previous: [] as QuaverSong[],
        playbackAttempt: 1,
        suppressNextTrackStart: false,
        isEmpty: true,
        loop: { type: LoopType.None, current: 0, max: -1 },
        channel: textChannel,
        add: vi.fn((song: QuaverSong) => {
            queue.tracks.push(song);
            queue.isEmpty = false;
        }),
        start: vi.fn(async () => {
            queue.current = queue.tracks.shift() ?? null;
            queue.isEmpty = queue.tracks.length === 0;
            return Boolean(queue.current);
        }),
        next: vi.fn(async () => {
            queue.current = queue.tracks.shift() ?? null;
            queue.isEmpty = queue.tracks.length === 0;
            return Boolean(queue.current);
        }),
        setLoop: vi.fn((type: LoopType) => {
            queue.loop.type = type;
        }),
        emit: vi.fn(),
    };

    const player: any = {
        client,
        guild,
        queue,
        node: {
            rest: {
                execute: vi.fn(),
            },
        },
        api: { session: { id: 'sess-1' } },
        voice: { channelId: 'vc-1', connect: vi.fn() },
        timeout: {},
        memory: {
            bassboost: false,
            nightcore: false,
            shuffle: false,
            alternate: false,
            adPlaytimeMs: 0,
            isAdPlaying: false,
        },
        playing: true,
        paused: false,
        position: 20_000,
        play: vi.fn(async () => player),
        seek: vi.fn(async () => player),
        seekTo: vi.fn(async () => 0),
        pause: vi.fn(async () => player),
        setPause: vi.fn(async () => 0),
        resume: vi.fn(async () => player),
        stop: vi.fn(async () => player),
        disconnect: vi.fn(async () => 0),
        clearQueue: vi.fn(async () => {
            queue.tracks = [];
            queue.isEmpty = true;
            return 0;
        }),
        setBassboost: vi.fn(async (enabled: boolean) => {
            player.memory.bassboost = enabled;
            return 0;
        }),
        setNightcore: vi.fn(async (enabled: boolean) => {
            player.memory.nightcore = enabled;
            return 0;
        }),
        setAlternate: vi.fn(async () => 0),
        recomputeQueue: vi.fn(),
        decorateQueue: vi.fn(() => queue.tracks),
        sendMessage: vi.fn(async () => ({ id: 'np-msg-1' })),
        logSessionEvent: vi.fn(),
        isAdTrack: vi.fn((track: QuaverSong) => Boolean((track as any).isAd)),
        isAutoplayTrack: vi.fn(() => Boolean(player.memory.isAutoplayActive)),
    };
    queue.player = player;
    client.music.players.create.mockReturnValue(player);
    client.music.players.createFromJSON.mockResolvedValue(player);
    client.music.players.fetch.mockResolvedValue(player);
    mockedMain.client = client;

    return { client, guild, player, queue, settingsMap };
}

describe('music event handlers', () => {
    let mockUpdateHandler: {
        restartInProgress: boolean;
        restartStrategy: string;
        restart: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
        mockUpdateHandler = {
            restartInProgress: false,
            restartStrategy: 'none',
            restart: vi.fn(async () => undefined),
        };
        setUpdateHandler(mockUpdateHandler as any);
        startup.started = true;

        const col = new Collection<string, unknown>();
        col.set('en', {
            MISC: {
                NONE: 'None',
                DASHBOARD: 'Dashboard',
                GET_PREMIUM: 'Get Premium',
                ADDED_BY: 'Added by <@%1>',
                MORE_THAN_A_DAY: '>24h',
                SOURCES: { YOUTUBE: 'YouTube' },
            },
            CMD: {
                PAUSE: { RESPONSE: { SUCCESS: 'Paused' } },
                LYRICS: {
                    MISC: {
                        ROMANIZE_FROM_KOREAN: 'Romanize KR',
                        ROMANIZE_FROM_JAPANESE: 'Romanize JP',
                        ROMANIZE_FROM_CHINESE: 'Romanize CN',
                    },
                },
            },
            MUSIC: {
                PLAYER: {
                    RESTORING: 'Restoring...',
                    TRACK_SKIPPED_ERROR: 'Skipped %1',
                    QUEUE_CLEARED_ERROR: 'Cleared queue due to errors',
                    LOOP_TRACK_DISABLED: 'Loop track disabled',
                    LOOP_QUEUE_DISABLED: 'Loop queue disabled',
                    RESTARTING: {
                        PENDING: 'Restart pending',
                        SESSION_RECOVERY_EXPLANATION: 'Recovery enabled',
                        SESSION_RECOVERY_DISABLED: 'Recovery disabled',
                        APOLOGY: 'Sorry',
                    },
                    PLAYING: {
                        AD: { TITLE: 'Ad', MESSAGE: 'Ad playing' },
                        NOW: {
                            SIMPLE: { TEXT: 'Now playing %1 (%2)', SOURCE: 'Source' },
                            DETAILED: {
                                TITLE: 'Now Playing',
                                TEXT: '%1 (%2)',
                                SOURCE: 'Source',
                                REMAINING: 'Remaining: %1',
                            },
                        },
                    },
                },
                QUEUE: { EMPTY: 'Queue empty' },
                AUTOPLAY: { STARTING: 'Autoplay starting...' },
                DISCONNECT: {
                    INACTIVITY: {
                        DISCONNECTED: 'Inactive',
                        WARNING: 'Warning <t:%1:R>',
                    },
                    ALONE: { DISCONNECTED: { DEFAULT: 'Alone' } },
                },
            },
        });
        setLocales(col);
    });

    afterEach(() => {
        setUpdateHandler(null as any);
        startup.started = false;
        data.guild = null as any;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('handles connected, disconnected, error, and ready cluster/session restoration events', async () => {
        const connected = (await import('../connected')).default;
        const disconnected = (await import('../disconnected')).default;
        const errorHandler = (await import('../error')).default;
        const readyHandler = (await import('../ready')).default;
        const { QuaverCluster } = await import('#src/lib/music');

        await connected.execute();
        disconnected.execute();
        expect(loggerMock.info).toHaveBeenCalled();
        expect(loggerMock.warn).toHaveBeenCalled();

        const { client, player } = makeEventEnv({ stayEnabled: true });
        await errorHandler.execute(new Error('fatal'));
        expect(mockUpdateHandler.restart).toHaveBeenCalledWith(
            'immediate',
            'lavalink',
            expect.any(Error),
        );

        const clusterInst = Object.create(QuaverCluster.prototype);
        clusterInst.hasAvailableOrRecoveringNodes = () => true;
        client.music = clusterInst;
        mockUpdateHandler.restart.mockClear();
        await errorHandler.execute(new Error('non-fatal'));
        expect(mockUpdateHandler.restart).not.toHaveBeenCalled();

        client.music = {
            ws: { session: { id: 's-1' } },
            players: {
                create: vi.fn(() => player),
                createFromJSON: vi.fn(async () => player),
            },
        };
        testSettings.sessionRecovery = { enabled: true, maxAge: 3600, maxAttempts: 2 };
        data.guild.instance.iterator = vi.fn(() =>
            (async function* iter() {
                yield [
                    'g-1',
                    { settings: { stay: { enabled: true, text: 'tc-1', channel: 'vc-1' } } },
                ];
            })(),
        );
        await readyHandler.execute({ took: 10, resumed: false });
        expect(player.voice.connect).toHaveBeenCalled();
    });

    it('handles queueFinish across restart pending, autoplay startup, stay mode, and inactivity timeout', async () => {
        vi.useFakeTimers();
        const queueFinish = (await import('../queueFinish')).default;
        const { guild, queue, player } = makeEventEnv({ autoplayEnabled: true });

        mockUpdateHandler.restartInProgress = true;
        await queueFinish.execute(queue);
        expect(player.sendMessage).toHaveBeenCalledTimes(1);
        mockUpdateHandler.restartInProgress = false;

        player.memory.lastPlayedTrack = makeTrack('seed-1');
        vi.spyOn(AutoplayService, 'generateRecommendations').mockResolvedValueOnce([
            makeTrack('auto-1'),
        ]);
        await queueFinish.execute(queue);
        expect(player.memory.isAutoplayActive).toBe(true);
        expect(queue.start).toHaveBeenCalled();

        const { queue: stayQueue, player: stayPlayer } = makeEventEnv({
            stayEnabled: true,
        });
        await queueFinish.execute(stayQueue);
        expect(stayPlayer.sendMessage).toHaveBeenCalledWith('Queue empty');

        const { queue: timeoutQueue, player: timeoutPlayer } = makeEventEnv();
        await queueFinish.execute(timeoutQueue);
        expect(timeoutPlayer.timeout.standard).toBeDefined();
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        expect(timeoutPlayer.disconnect).toHaveBeenCalled();
        expect(guild).toBeDefined();
    });

    it('handles trackStart for ads, simple/detailed formats, restart pause, and autolyrics', async () => {
        vi.useFakeTimers();
        const trackStart = (await import('../trackStart')).default;

        const adEnv = makeEventEnv();
        await trackStart.execute(
            adEnv.queue,
            makeTrack('ad-1', { isAd: true }),
        );
        expect(adEnv.player.memory.isAdPlaying).toBe(true);
        expect(adEnv.player.sendMessage).toHaveBeenCalledTimes(1);

        const detailedEnv = makeEventEnv({ format: 'detailed' });
        detailedEnv.settingsMap.set('autolyrics', true);
        testSettings.features.autolyrics.enabled = true;
        testSettings.features.autolyrics.whitelist = false;
        const koreanTrack = makeTrack('t-kr');
        detailedEnv.queue.current = koreanTrack;
        detailedEnv.player.node.rest.execute.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    lines: [{ timestamp: 0, line: '안녕하세요 사랑' }],
                }),
                { status: 200 },
            ),
        );

        const p = trackStart.execute(detailedEnv.queue, koreanTrack);
        await vi.advanceTimersByTimeAsync(1100);
        await p;
        expect(detailedEnv.player.memory.currentNowPlayingMessageId).toBe(
            'np-msg-1',
        );
        expect(detailedEnv.player.sendMessage).toHaveBeenCalledTimes(2);
    });

    it('handles trackException and trackStuck recovery, limits, concurrent suppression, and fallback skipping', async () => {
        const trackException = (await import('../trackException')).default;
        const trackStuck = (await import('../trackStuck')).default;

        const { player, queue } = makeEventEnv();
        const t1 = makeTrack('t-1');
        queue.current = t1;
        player.position = 20_000;

        await trackException.execute(player, {
            exception: {
                message: null,
                severity: 'common',
                cause: 'java.io.IOException',
            },
        });
        expect(player.memory.recoveringTrack).toBeDefined();
        expect(player.play).toHaveBeenLastCalledWith(t1, { position: 15_000 });

        player.memory.recoveryAttempts = {
            attempt: queue.playbackAttempt,
            id: t1.id,
            encoded: t1.encoded,
            count: 2,
        };
        await trackStuck.execute(player, { thresholdMs: 5000 });
        expect(queue.next).toHaveBeenCalledWith(true);

        const stuckEnv = makeEventEnv();
        stuckEnv.player.position = 12_000;
        stuckEnv.player.play.mockRejectedValueOnce(new Error('patch failed'));
        await trackStuck.execute(stuckEnv.player, { thresholdMs: 5000 });
        expect(stuckEnv.queue.next).toHaveBeenCalledWith(true);
    });

    it('handles trackEnd across premature pause replay, loadFailed thresholds, ad breaks, loop disables, and alone disconnect', async () => {
        const trackEnd = (await import('../trackEnd')).default;

        const pauseEnv = makeEventEnv();
        const t1 = makeTrack('t-1');
        pauseEnv.player.position = 20_000;
        pauseEnv.player.memory.lastResumeTime = Date.now() - 5000;
        pauseEnv.player.memory.lastPauseDuration = 90_000;
        await trackEnd.execute(pauseEnv.queue, t1, 'finished');
        expect(pauseEnv.player.play).toHaveBeenCalledWith(t1);
        expect(pauseEnv.player.seek).toHaveBeenCalledWith(20_000);

        const failEnv = makeEventEnv();
        failEnv.player.memory.failureCount = 2;
        failEnv.player.memory.isAutoplayActive = true;
        failEnv.player.memory.autoplayFailureCount = 4;
        await trackEnd.execute(failEnv.queue, t1, 'loadFailed');
        expect(failEnv.player.clearQueue).toHaveBeenCalledTimes(1);
        expect(failEnv.player.memory.isAutoplayActive).toBe(false);

        const adEndEnv = makeEventEnv();
        adEndEnv.player.memory.isAdPlaying = true;
        adEndEnv.player.memory.savedFilters = { bassboost: true, nightcore: false };
        await trackEnd.execute(
            adEndEnv.queue,
            makeTrack('ad-1', { isAd: true }),
            'finished',
        );
        expect(adEndEnv.player.setBassboost).toHaveBeenCalledWith(true, true);
        expect(adEndEnv.queue.next).toHaveBeenCalled();

        const adInsertEnv = makeEventEnv({ premium: WhitelistStatus.NotWhitelisted });
        testSettings.ads = {
            enabled: true,
            intervalMinutes: 1,
            urls: ['https://example.com/ad.mp3'],
        };
        adInsertEnv.player.memory.adPlaytimeMs = 120_000;
        adInsertEnv.player.memory.trackStartTime = Date.now() - 10_000;
        adInsertEnv.player.memory.bassboost = true;
        adInsertEnv.client.music.api.loadTracks.mockResolvedValueOnce({
            loadType: 'track',
            data: makeTrack('ad-loaded'),
        });
        await trackEnd.execute(adInsertEnv.queue, t1, 'finished');
        expect(adInsertEnv.player.memory.isAdPlaying).toBe(true);
        expect(adInsertEnv.player.play).toHaveBeenCalled();

        const aloneEnv = makeEventEnv({ humanCount: 0, stayEnabled: false });
        const shortTrack = makeTrack('short', { info: { length: 10_000 } });
        aloneEnv.queue.loop.type = LoopType.Song;
        await trackEnd.execute(aloneEnv.queue, shortTrack, 'finished');
        expect(aloneEnv.queue.setLoop).toHaveBeenCalledWith(LoopType.None);
        expect(aloneEnv.player.disconnect).toHaveBeenCalled();
    });

    it('covers ready.ts missing session retry, invalid restore skip, bot/human pause restore, ad restore, non-resumed seek, and empty timeout', async () => {
        vi.useFakeTimers();
        const readyHandler = (await import('../ready')).default;
        const { PlayerStateManager } = await import('#src/lib/music');
        testSettings.sessionRecovery = { enabled: true, maxAge: 3600, maxAttempts: 2 };

        const env = makeEventEnv({ stayEnabled: false });
        env.client.music.ws.session = null;
        const execSpy = vi.spyOn(readyHandler, 'execute');
        await readyHandler.execute({ took: 5, resumed: false });
        env.client.music.ws.session = { id: 'sess-ready' };
        env.player.paused = true;
        env.player.playing = false;
        env.queue.current = null;
        env.queue.tracks = [];

        const deleteSpy = vi
            .spyOn(PlayerStateManager.prototype, 'delete')
            .mockResolvedValue(undefined);
        vi.spyOn(PlayerStateManager.prototype, 'save').mockResolvedValue(undefined);
        const readSpy = vi.spyOn(PlayerStateManager.prototype, 'read');
        const shouldSpy = vi.spyOn(PlayerStateManager.prototype, 'shouldRestore');

        readSpy.mockResolvedValueOnce({ attempts: 5 });
        shouldSpy.mockReturnValueOnce(false);
        await vi.advanceTimersByTimeAsync(1100);
        expect(execSpy).toHaveBeenCalledTimes(2);
        expect(deleteSpy).toHaveBeenCalled();

        const adSnap = {
            version: 1,
            guildId: 'g-1',
            voiceChannelId: 'vc-1',
            textChannelId: 'tc-1',
            volume: 100,
            playing: true,
            paused: true,
            position: 5000,
            loop: LoopType.None,
            queue: { current: makeTrack('snap-ad', { isAd: true }), tracks: [] },
            effects: { bassboost: false, nightcore: false },
            memory: {
                shuffle: false,
                alternate: false,
                isAdPlaying: true,
                savedFilters: { bassboost: true, nightcore: false },
            },
            sessionLogs: [{ timestamp: 1, action: 'PAUSE', userId: null, userTag: null, details: null }],
        };
        readSpy.mockResolvedValueOnce({ 'g-1': adSnap } as any);
        shouldSpy.mockReturnValueOnce(true);
        env.data_iter_called = true;
        env.data_guild_set = true;
        data.guild.instance.iterator = vi.fn(() => ({
            next: vi
                .fn()
                .mockResolvedValueOnce({ done: false, value: ['g-1', {}] })
                .mockResolvedValue({ done: true, value: undefined }),
            [Symbol.asyncIterator]() {
                return this;
            },
        })) as any;
        env.player.playing = true;
        await readyHandler.execute({ took: 5, resumed: true });
        expect(env.player.setPause).toHaveBeenCalledWith(false);
        expect(env.player.stop).toHaveBeenCalled();
        expect(env.player.queue.start).toHaveBeenCalled();

        const nonResumedSnap = {
            ...adSnap,
            playing: true,
            paused: true,
            queue: { current: makeTrack('snap-track'), tracks: [] },
            memory: { shuffle: false, alternate: false, isAdPlaying: false },
            sessionLogs: [{ timestamp: 1, action: 'PAUSE', userId: 'u-1', userTag: 'User#1', details: null }],
        };
        readSpy.mockResolvedValueOnce({ 'g-1': nonResumedSnap } as any);
        shouldSpy.mockReturnValueOnce(true);
        data.guild.instance.iterator = vi.fn(() => ({
            next: vi
                .fn()
                .mockResolvedValueOnce({ done: false, value: ['g-1', {}] })
                .mockResolvedValue({ done: true, value: undefined }),
            [Symbol.asyncIterator]() {
                return this;
            },
        })) as any;
        env.player.queue.current = null;
        env.player.queue.tracks = [];
        await readyHandler.execute({ took: 5, resumed: false });
        expect(env.player.play).toHaveBeenCalled();
        expect(env.player.seekTo).toHaveBeenCalledWith(5000);
        expect(env.player.timeout.standard).toBeDefined();
        expect(env.player.restoredPaused).toBe(true);
    });

    it('does not unpause a human-paused restored player when the restored track starts', async () => {
        const trackStart = (await import('../trackStart')).default;

        const restoredEnv = makeEventEnv({ format: 'simple' });
        const restoredTrack = makeTrack('restored-paused');
        restoredEnv.queue.current = restoredTrack;
        restoredEnv.player.restoredPaused = true;
        await trackStart.execute(restoredEnv.queue, restoredTrack);
        expect(restoredEnv.player.pause).not.toHaveBeenCalled();

        const normalEnv = makeEventEnv({ format: 'simple' });
        const normalTrack = makeTrack('normal');
        normalEnv.queue.current = normalTrack;
        await trackStart.execute(normalEnv.queue, normalTrack);
        expect(normalEnv.player.pause).toHaveBeenCalledWith(false);
    });

    it('re-pauses a human-paused restored player when Lavalink resumes it playing', async () => {
        const readyHandler = (await import('../ready')).default;
        const { PlayerStateManager } = await import('#src/lib/music');
        testSettings.sessionRecovery = { enabled: true, maxAge: 3600, maxAttempts: 2 };

        const env = makeEventEnv({ stayEnabled: true });
        env.player.paused = false;
        env.player.playing = true;
        env.player.restoredFromResumedSession = true;
        env.player.node = { ws: { session: { id: 'sess-1' } } };
        env.player.api = { session: { id: 'sess-1' } };

        const snap = {
            version: 1,
            guildId: 'g-1',
            voiceChannelId: 'vc-1',
            textChannelId: 'tc-1',
            volume: 100,
            playing: true,
            paused: true,
            position: 5000,
            loop: LoopType.None,
            queue: { current: makeTrack('snap-paused'), tracks: [] },
            effects: { bassboost: false, nightcore: false },
            memory: { shuffle: false, alternate: false, isAdPlaying: false },
            sessionLogs: [
                {
                    timestamp: 1,
                    action: 'PAUSE',
                    userId: 'u-1',
                    userTag: 'User#1',
                    details: null,
                },
            ],
        };
        vi.spyOn(PlayerStateManager.prototype, 'delete').mockResolvedValue(undefined);
        vi.spyOn(PlayerStateManager.prototype, 'save').mockResolvedValue(undefined);
        vi.spyOn(PlayerStateManager.prototype, 'read').mockResolvedValueOnce({
            'g-1': snap,
        } as any);
        vi.spyOn(PlayerStateManager.prototype, 'shouldRestore').mockReturnValueOnce(true);
        data.guild.instance.iterator = vi.fn(() => ({
            next: vi
                .fn()
                .mockResolvedValueOnce({ done: false, value: ['g-1', {}] })
                .mockResolvedValue({ done: true, value: undefined }),
            [Symbol.asyncIterator]() {
                return this;
            },
        })) as any;

        await readyHandler.execute({ took: 5, resumed: true });
        expect(env.player.setPause).toHaveBeenCalledWith(true, {
            id: 'u-1',
            tag: 'User#1',
        });
        expect(env.player.restoredPaused).toBe(true);
    });

    it('covers trackException.ts and trackStuck.ts missing tracks, limits, post-pause skips, and fallback failures', async () => {
        const trackException = (await import('../trackException')).default;
        const trackStuck = (await import('../trackStuck')).default;

        const env = makeEventEnv();
        env.queue.current = null;
        await trackException.execute(env.player, {
            exception: { message: 'x', severity: 'fault', cause: 'Err' },
        });
        await trackStuck.execute(env.player, { thresholdMs: 5000 });
        expect(env.player.play).not.toHaveBeenCalled();

        const t1 = makeTrack('exc-1');
        env.queue.current = t1;
        env.player.position = 25_000;
        env.player.memory.lastResumeTime = Date.now() - 2000;
        env.player.memory.lastPauseDuration = 90_000;
        await trackStuck.execute(env.player, { thresholdMs: 5000 });
        expect(env.player.play).not.toHaveBeenCalled();

        await trackException.execute(env.player, {
            exception: { message: 'EOF', severity: 'suspicious', cause: 'java.io.EOFException' },
        });
        expect(env.player.play).toHaveBeenCalledWith(t1, { position: 25_000 });

        env.player.memory.recoveryAttempts = {
            attempt: env.queue.playbackAttempt,
            id: t1.id,
            encoded: t1.encoded,
            count: 2,
        };
        env.player.play.mockClear();
        await trackException.execute(env.player, {
            exception: { message: 'timeout', severity: 'common', cause: 'java.io.IOException' },
        });
        expect(env.player.play).not.toHaveBeenCalled();

        delete env.player.memory.recoveryAttempts;
        env.player.memory.failureCount = 2;
        env.player.play.mockRejectedValueOnce(new Error('replay failed'));
        await trackException.execute(env.player, {
            exception: { message: 'timed out', severity: 'common', cause: 'java.io.IOException' },
        });
        expect(env.player.clearQueue).toHaveBeenCalledTimes(1);
        expect(env.queue.next).toHaveBeenCalledWith(true);

        env.player.memory.lastPauseDuration = 0;
        delete env.player.memory.recoveryAttempts;
        await trackStuck.execute(env.player, { thresholdMs: 5000 });
        expect(env.player.play).toHaveBeenCalled();
    });

    it('covers trackStart.ts transforms/restart/autolyrics and trackEnd.ts suppression/loop/autoplay/channel branches', async () => {
        vi.useFakeTimers();
        const trackStart = (await import('../trackStart')).default;
        const trackEnd = (await import('../trackEnd')).default;

        const startEnv = makeEventEnv({ format: 'simple' });
        const streamTrack = makeTrack('s-1', { info: { isStream: true, length: 90_000_000 } });
        startEnv.queue.current = streamTrack;
        startEnv.player.memory.shuffle = true;
        startEnv.player.memory.alternate = true;
        startEnv.player.memory.originalQueue = [streamTrack];
        startEnv.player.memory.shuffledQueue = ['s-1'];
        startEnv.player.timeout.standard = setTimeout(() => undefined, 10_000);
        startEnv.settingsMap.set('smartqueue.whitelisted', WhitelistStatus.NotWhitelisted);
        (data.guild.get as any).mockImplementation(async (_gid: string, key: string) => {
            if (key === 'features.smartqueue.whitelisted') return WhitelistStatus.NotWhitelisted;
            if (key.startsWith('settings.')) return startEnv.settingsMap.get(key.slice('settings.'.length));
            return undefined;
        });
        testSettings.features.smartqueue.whitelist = true;
        testSettings.features.web = { enabled: true, port: 3000, allowedOrigins: [], https: { enabled: false, key: 'k', cert: 'c' }, dashboardURL: 'https://dash.example' } as any;
        mockUpdateHandler.restartInProgress = true;
        mockUpdateHandler.restartStrategy = 'track';
        await trackStart.execute(startEnv.queue, streamTrack);
        expect(startEnv.player.setAlternate).toHaveBeenCalledWith(false);
        expect(startEnv.player.setPause).toHaveBeenCalledWith(true);

        mockUpdateHandler.restartInProgress = false;
        const jpEnv = makeEventEnv({ format: 'simple' });
        const jpTrack = makeTrack('jp-1', { info: { length: 100_000_000 } });
        jpEnv.queue.current = jpTrack;
        jpEnv.settingsMap.set('autolyrics', true);
        testSettings.features.autolyrics.enabled = true;
        jpEnv.player.node.rest.execute.mockResolvedValueOnce(
            new Response(JSON.stringify({ lines: [{ timestamp: 0, line: 'こんにちは' }] })),
        );
        const jpPromise = trackStart.execute(jpEnv.queue, jpTrack);
        await vi.advanceTimersByTimeAsync(1100);
        await jpPromise;
        expect(jpEnv.player.sendMessage).toHaveBeenCalledTimes(2);

        const recEnv = makeEventEnv();
        const t1 = makeTrack('rec-1');
        recEnv.player.memory.recoveringTrack = {
            token: Symbol('r'),
            attempt: recEnv.queue.playbackAttempt,
            id: t1.id,
            encoded: t1.encoded,
        };
        await trackEnd.execute(recEnv.queue, t1, 'loadFailed');
        expect(recEnv.player.sendMessage).not.toHaveBeenCalled();

        const adFailEnv = makeEventEnv();
        adFailEnv.player.memory.savedFilters = { bassboost: false, nightcore: true };
        await trackEnd.execute(adFailEnv.queue, makeTrack('ad-f', { isAd: true }), 'loadFailed');
        expect(adFailEnv.player.setNightcore).toHaveBeenCalledWith(true, true);

        const loopEnv = makeEventEnv();
        const shortTrack = makeTrack('sh-q', { info: { length: 5000 } });
        loopEnv.queue.loop.type = LoopType.Queue;
        loopEnv.player.memory.shuffle = true;
        loopEnv.player.memory.originalQueue = [];
        loopEnv.player.memory.shuffledQueue = [];
        loopEnv.player.memory.isAutoplayActive = true;
        loopEnv.player.memory.autoplayQueue = [makeTrack('ap-next')];
        loopEnv.guild.channels.cache.delete('vc-1');
        await trackEnd.execute(loopEnv.queue, shortTrack, 'finished');
        expect(loopEnv.queue.setLoop).toHaveBeenCalledWith(LoopType.None);
        expect(loopEnv.queue.add).toHaveBeenCalled();

        const cleanupEnv = makeEventEnv();
        cleanupEnv.queue.isEmpty = true;
        cleanupEnv.queue.current = shortTrack;
        await trackEnd.execute(cleanupEnv.queue, shortTrack, 'cleanup');
        expect(cleanupEnv.queue.emit).toHaveBeenCalledWith('finish');
    });
});
