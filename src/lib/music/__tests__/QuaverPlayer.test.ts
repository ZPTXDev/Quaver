import { data } from '#src/lib/data';
import { WhitelistStatus } from '#src/lib/guild';
import { setLocales } from '#src/lib/locales';
import { setUpdateHandler, startup } from '#src/lib/state';
import type { QuaverSong } from '#src/lib/util';
import { Collection, PermissionsBitField } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggerMock, testSettings } from '../../../../vitest.setup';
import { LavalinkNode, LavalinkWSClientState } from '../lavalink';
import { QUAVER_EFFECTS, QuaverPlayer } from '../QuaverPlayer';
import { LoopType } from '../QuaverQueue';
import { PlayerResponse } from '../types';

const mockUpdateHandler = { restartInProgress: false };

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

function createGuildAndPlayer(options: {
    hasSendPerms?: boolean;
    commDisabled?: boolean;
    whitelist?: WhitelistStatus;
    silentMessages?: boolean;
    position?: number;
} = {}): {
    guild: any;
    node: LavalinkNode;
    player: QuaverPlayer;
    apiUpdate: ReturnType<typeof vi.fn>;
    sendMock: ReturnType<typeof vi.fn>;
    emitMock: ReturnType<typeof vi.fn>;
    destroyPlayerMock: ReturnType<typeof vi.fn>;
} {
    const emitMock = vi.fn();
    const destroyPlayerMock = vi.fn(async () => true);
    const sendGatewayCommand = vi.fn();
    const sendMock = vi.fn(async () => ({ id: 'sent-1' }));

    const perms = new PermissionsBitField([
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.SendMessages,
    ]);
    const textChannel: any = {
        id: 'tc-1',
        permissionsFor: vi.fn(() => ({
            has: (required: PermissionsBitField): boolean =>
                options.hasSendPerms !== false &&
                perms.has(required),
        })),
        send: sendMock,
    };

    const node = new LavalinkNode({
        info: { host: '127.0.0.1', port: 2333, auth: 'pw' },
        discord: { userId: 'bot-1', sendGatewayCommand },
    });

    let currentTrack: QuaverSong | null = null;
    const apiUpdate = vi.fn(async (body: Record<string, unknown>) => {
        if (body.track && typeof body.track === 'object') {
            const trackBody = body.track as { encoded?: string | null };
            currentTrack = trackBody.encoded ? makeTrack('active') : null;
        }
        return {
            guildId: 'g-1',
            track: currentTrack,
            volume: (body.volume as number | undefined) ?? 100,
            paused: (body.paused as boolean | undefined) ?? false,
            state: {
                time: Date.now(),
                position:
                    (body.position as number | undefined) ??
                    options.position ??
                    0,
                connected: true,
                ping: 15,
            },
            voice: {
                token: 'vtok',
                endpoint: 'sin.discord.media:443',
                sessionId: 'vs-1',
                channelId: 'vc-1',
            },
            filters: (body.filters as Record<string, unknown> | undefined) ?? {},
        };
    });

    node.ws.session = {
        id: 'sess-1',
        player: vi.fn(() => ({
            fetch: vi.fn(),
            fetchOrNull: vi.fn(async () => null),
            update: apiUpdate,
            delete: vi.fn(async () => undefined),
            remove: vi.fn(async () => true),
        })),
        players: vi.fn(async () => []),
        update: vi.fn(),
    } as any;

    const musicFacade: any = {
        ws: { state: LavalinkWSClientState.Ready },
        players: {
            destroy: destroyPlayerMock,
        },
        emit: vi.fn(),
    };

    const client: any = {
        user: { id: 'bot-1', tag: 'Quaver#0001' },
        users: {
            cache: new Collection([
                [
                    'user-1',
                    {
                        id: 'user-1',
                        tag: 'UserOne#0001',
                        avatarURL: () => 'https://cdn.example/u1.png',
                    },
                ],
            ]),
        },
        guilds: { cache: new Collection() },
        music: musicFacade,
        io: { to: vi.fn(() => ({ emit: emitMock })) },
        connectionHealth: { updateMediaEndpoint: vi.fn() },
    };

    const guild: any = {
        id: 'g-1',
        name: 'Guild One',
        client,
        channels: {
            cache: new Collection([['tc-1', textChannel]]),
            fetch: vi.fn(async (id: string) =>
                id === 'tc-1' ? textChannel : null,
            ),
        },
        members: {
            me: {
                isCommunicationDisabled: () => Boolean(options.commDisabled),
                voice: { channelId: 'vc-1', channel: { id: 'vc-1' } },
            },
        },
    };
    client.guilds.cache.set('g-1', guild);

    const guildMap = new Map<string, unknown>();
    guildMap.set('settings.silentmessages', options.silentMessages ?? true);
    data.guild = {
        get: vi.fn(async (_gid: string, key: string) => {
            if (key === 'features.stay.whitelisted') {
                return options.whitelist ?? WhitelistStatus.Permanent;
            }
            return guildMap.get(key);
        }),
        set: vi.fn(async (_gid: string, key: string, val: unknown) => {
            guildMap.set(key, val);
            return true;
        }),
        unset: vi.fn(async () => true),
    } as any;

    const player = new QuaverPlayer(node, guild);
    player.queue.channel = textChannel;
    return {
        guild,
        node,
        player,
        apiUpdate,
        sendMock,
        emitMock,
        destroyPlayerMock,
    };
}

describe('QuaverPlayer', () => {
    beforeEach(() => {
        const col = new Collection<string, unknown>();
        col.set('en', {
            MISC: { NONE: 'None' },
            MUSIC: {
                DISCONNECT: { INACTIVITY: { CANCELED: 'Canceled' } },
            },
        });
        setLocales(col);
        testSettings.features.stay.enabled = true;
        testSettings.features.stay.whitelist = false;
        testSettings.features.web.enabled = true;
        mockUpdateHandler.restartInProgress = false;
        setUpdateHandler(mockUpdateHandler as any);
        startup.started = true;
    });

    afterEach(() => {
        mockUpdateHandler.restartInProgress = false;
        setUpdateHandler(null as any);
        startup.started = false;
        data.guild = null as any;
        vi.restoreAllMocks();
    });

    it('sends formatted component messages safely across silent, missing-perm, timeout, and error paths', async () => {
        const { player, sendMock } = createGuildAndPlayer({ silentMessages: true });
        await player.sendMessage('Hello world');
        expect(sendMock).toHaveBeenCalledTimes(1);
        expect(sendMock.mock.calls[0][0].flags).toHaveLength(2);

        const nonSilent = createGuildAndPlayer({ silentMessages: false });
        await nonSilent.player.sendMessage('Loud');
        expect(nonSilent.sendMock.mock.calls[0][0].flags).toHaveLength(1);

        const noPerm = createGuildAndPlayer({ hasSendPerms: false });
        expect(await noPerm.player.sendMessage('Blocked')).toBeUndefined();

        const mutedBot = createGuildAndPlayer({ commDisabled: true });
        expect(await mutedBot.player.sendMessage('Timed out')).toBeUndefined();

        sendMock.mockRejectedValueOnce(new Error('Discord 500'));
        expect(await player.sendMessage('Fail')).toBeUndefined();
        expect(loggerMock.error).toHaveBeenCalled();

        player.queue.channel = null;
        expect(await player.sendMessage('No channel')).toBeUndefined();
    });

    it('logs bounded session events and computes restartReady', async () => {
        const { player, emitMock } = createGuildAndPlayer();
        player.logSessionEvent('JOIN', 'user-1', 'vc-1');
        player.logSessionEvent('LOOP', { id: 'u2', tag: 'Two#0002' }, 'song');
        for (let i = 0; i < 105; i++) {
            player.logSessionEvent(`EVT_${i}`, null, null);
        }
        expect(player.sessionLogs).toHaveLength(100);
        expect(player.sessionLogs[0].action).toBe('EVT_5');
        await vi.waitFor((): void => {
            expect(emitMock).toHaveBeenCalledWith(
                'sessionLogUpdate',
                player.sessionLogs,
            );
        });

        player.playing = true;
        player.paused = false;
        mockUpdateHandler.restartInProgress = true;
        expect(player.restartReady).toBe(false);
        player.paused = true;
        expect(player.restartReady).toBe(true);
    });

    it('adds tracks, manages shuffle/alternate/queue transforms, and respects bug #1621 feature conflicts', async () => {
        const { player } = createGuildAndPlayer();
        const t1 = makeTrack('t1');
        const t2 = makeTrack('t2');
        const t3 = makeTrack('t3');
        const t4 = makeTrack('t4');

        mockUpdateHandler.restartInProgress = true;
        expect(await player.addTracksToQueue(t1, 'user-1')).toBe(
            PlayerResponse.RestartInProgress,
        );
        mockUpdateHandler.restartInProgress = false;

        expect(await player.addTracksToQueue(t1, 'user-1')).toBe('0');
        expect(await player.addTracksToQueue([t2, t3], 'user-1', false, true)).toBe(
            '1 - 2',
        );
        expect(await player.addTracksToQueue(t4, 'user-1')).toBe('3');
        expect(player.queue.tracks).toHaveLength(3);

        expect(await player.moveQueuedTrack(1, 3, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.queue.tracks.map((t) => t.id)).toEqual(['t3', 't4', 't2']);
        expect(await player.moveQueuedTrack(0, 2)).toBe(
            PlayerResponse.InputOutOfRange,
        );

        expect(await player.setShuffle(true, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.memory.shuffle).toBe(true);
        expect(await player.moveQueuedTrack(1, 2)).toBe(
            PlayerResponse.FeatureConflict,
        );
        expect(await player.skipToQueuedTrack(2)).toBe(
            PlayerResponse.FeatureConflict,
        );

        expect(await player.setAlternate(true, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.memory.alternate).toBe(true);
        expect(await player.removeQueuedTrack(1, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(await player.removeQueuedTrack(99)).toBe(
            PlayerResponse.InputOutOfRange,
        );

        expect(await player.setShuffle(false)).toBe(PlayerResponse.Success);
        expect(await player.setAlternate(false)).toBe(PlayerResponse.Success);
        expect(player.memory.originalQueue).toBeUndefined();

        expect(await player.clearQueue('user-1')).toBe(PlayerResponse.Success);
        expect(await player.clearQueue('user-1')).toBe(
            PlayerResponse.QueueInsufficientTracks,
        );
        expect(await player.moveQueuedTrack(1, 2)).toBe(
            PlayerResponse.QueueInsufficientTracks,
        );
    });

    it('controls pause, seek, reset, volume, unmute, effects, loop mode, skip, previous, bindTextChannel, stay, disconnect, and serialization', async () => {
        const { player, apiUpdate, destroyPlayerMock } = createGuildAndPlayer({
            position: 4000,
        });
        const t1 = makeTrack('t1');
        const t2 = makeTrack('t2');
        const stream = makeTrack('stream', { info: { isStream: true, length: 0 } });

        expect(await player.seekTo(5000)).toBe(PlayerResponse.PlayerIdle);
        expect(await player.reset()).toBe(PlayerResponse.PlayerIdle);
        expect(await player.playPreviousTrack()).toBe(
            PlayerResponse.NoPreviousTracks,
        );

        player.queue.current = stream;
        player.playing = true;
        expect(await player.seekTo(5000)).toBe(PlayerResponse.PlayerIsStream);

        player.queue.current = t1;
        await player.play(t1);
        expect(await player.seekTo(-1)).toBe(PlayerResponse.InputOutOfRange);
        expect(await player.seekTo(10_000, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(await player.reset('user-1')).toBe(PlayerResponse.Success);

        player.queue.current = t1;
        await player.play(t1);
        expect(await player.setPause(true, 'user-1')).toBe(PlayerResponse.Success);
        expect(await player.setPause(true)).toBe(
            PlayerResponse.PlayerStateUnchanged,
        );
        expect(player.memory.pausedTimestamp).toBeTypeOf('number');
        expect(await player.setPause(false, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.memory.lastPauseDuration).toBeTypeOf('number');

        expect(await player.setVolumeTo(201)).toBe(PlayerResponse.InputOutOfRange);
        expect(await player.setVolumeTo(75, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        await player.setVolumeTo(0);
        expect(await player.unmute('user-1')).toBe(PlayerResponse.Success);
        expect(player.volume).toBe(75);
        expect(await player.unmute()).toBe(PlayerResponse.PlayerStateUnchanged);

        expect(await player.setBassboost(true, false, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(await player.setNightcore(true, true, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.effects.has(QUAVER_EFFECTS.bassboost.id)).toBe(true);
        expect(player.effects.has(QUAVER_EFFECTS.nightcore.id)).toBe(true);
        expect(apiUpdate).toHaveBeenCalled();

        expect(await player.setLoopMode(LoopType.Song, 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.queue.loop.type).toBe(LoopType.Song);

        expect(await player.setStay(true, 'user-1')).toBe(PlayerResponse.Success);
        expect(await player.setStay(false, 'user-1')).toBe(PlayerResponse.Success);
        testSettings.features.stay.enabled = false;
        expect(await player.setStay(true)).toBe(PlayerResponse.FeatureDisabled);

        expect(
            await player.bindTextChannel(
                { id: 'tc-1', permissionsFor: () => ({ has: () => true }) } as any,
                'user-1',
            ),
        ).toBe(PlayerResponse.Success);

        player.memory.trackHistory = [t1];
        expect(await player.playPreviousTrack('user-1')).toBe(
            PlayerResponse.Success,
        );

        player.queue.add([t2, makeTrack('t3')]);
        expect(await player.skipCurrentTrack('user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(await player.skipToQueuedTrack(1, 'user-1')).toBe(
            PlayerResponse.Success,
        );

        player.memory.isAutoplayActive = true;
        player.memory.autoplayQueue = [t2];
        player.queue.tracks = [t1, t2];
        expect(player.isAutoplayTrack()).toBe(true);
        expect(player.decorateQueue().map((t) => t.id)).toEqual(['t1']);

        const adSong = { ...t1, isAd: true } as QuaverSong;
        expect(player.isAdTrack(adSong)).toBe(true);

        player.memory.isAdPlaying = true;
        player.queue.current = adSong;
        expect(await player.setPause(true)).toBe(PlayerResponse.AdPlaying);
        expect(await player.seekTo(1000)).toBe(PlayerResponse.AdPlaying);
        expect(await player.skipCurrentTrack()).toBe(PlayerResponse.AdPlaying);
        expect(await player.reset()).toBe(PlayerResponse.AdPlaying);

        player.memory.preAdPlaytimeMs = 123_456;
        const json = player.toJSON();
        expect(json.version).toBe(1);
        expect(json.guildId).toBe('g-1');
        expect(json.queue.current).toBeNull();

        expect(await player.disconnect('vc-1', 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(destroyPlayerMock).toHaveBeenCalledWith('g-1');
    });

    it('covers autoplay clearing on add, >5 non-contiguous indices, channel permission errors, feature blocks, and non-ad serialization', async () => {
        const { player, destroyPlayerMock } = createGuildAndPlayer();
        const tracks = Array.from({ length: 7 }, (_, i) =>
            makeTrack(`bulk-${i + 1}`),
        );

        player.memory.isAutoplayActive = true;
        player.memory.autoplayQueue = [tracks[0]];
        player.memory.shuffle = true;
        player.queue.current = makeTrack('curr');
        player.playing = true;
        player.memory.originalQueue = [makeTrack('existing')];
        player.queue.tracks = [makeTrack('existing')];
        const addedPos = await player.addTracksToQueue(tracks, 'user-1', true);
        expect(player.memory.isAutoplayActive).toBe(false);
        expect(typeof addedPos).toBe('string');

        player.memory.shuffle = false;
        expect(await player.setShuffle(false)).toBe(PlayerResponse.Success);
        expect(await player.setAlternate(false)).toBe(PlayerResponse.Success);

        testSettings.features.smartqueue.enabled = false;
        expect(await player.setAlternate(true)).toBe(
            PlayerResponse.FeatureDisabled,
        );
        testSettings.features.smartqueue.enabled = true;
        testSettings.features.smartqueue.whitelist = true;
        (data.guild.get as any).mockResolvedValueOnce(
            WhitelistStatus.NotWhitelisted,
        );
        expect(await player.setAlternate(true)).toBe(
            PlayerResponse.FeatureNotWhitelisted,
        );

        expect(
            await player.bindTextChannel(
                { id: 'tc-deny', permissionsFor: () => ({ has: () => false }) } as any,
            ),
        ).toBe(PlayerResponse.InsufficientPermissions);

        expect(await player.setVolumeTo(-1)).toBe(PlayerResponse.InputOutOfRange);
        await player.setVolumeTo(0);
        expect(await player.setVolumeTo(80)).toBe(PlayerResponse.Success);
        expect(player.memory.previousVolume).toBeUndefined();

        expect(await player.setLoopMode(LoopType.Queue)).toBe(
            PlayerResponse.Success,
        );
        expect(await player.setLoopMode(LoopType.None)).toBe(
            PlayerResponse.Success,
        );

        const curr = makeTrack('stay-cur');
        player.queue.current = curr;
        player.memory.trackHistory = [makeTrack('hist-1')];
        expect(await player.playPreviousTrack('user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.queue.tracks[0].id).toBe('stay-cur');

        const nonAdJson = player.toJSON();
        expect(nonAdJson.queue.current).not.toBeNull();

        player.queue.tracks = [makeTrack('keep-1'), makeTrack('target-2')];
        expect(
            await player.removeQueuedTrack(1, 'user-1', false, 'gone-track'),
        ).toBe(PlayerResponse.InputOutOfRange);
        expect(player.queue.tracks.map((t) => t.id)).toEqual([
            'keep-1',
            'target-2',
        ]);
        expect(
            await player.removeQueuedTrack(1, 'user-1', false, 'target-2'),
        ).toBe(PlayerResponse.Success);
        expect(player.queue.tracks.map((t) => t.id)).toEqual(['keep-1']);

        player.playing = false;
        player.paused = false;
        player.queue.current = null;
        expect(await player.skipCurrentTrack()).toBe(PlayerResponse.PlayerIdle);
        expect(destroyPlayerMock).not.toHaveBeenCalled();
    });

    it('does not re-add a track replayed via /previous to history when skipped', async () => {
        const { player } = createGuildAndPlayer();
        const t1 = makeTrack('t1');
        const t2 = makeTrack('t2');

        player.queue.current = t2;
        player.playing = true;
        player.memory.trackHistory = [t1];

        expect(await player.playPreviousTrack('user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.queue.current?.id).toBe('t1');
        expect(player.queue.current?.fromHistory).toBe(true);
        expect(player.queue.tracks.map((t) => t.id)).toEqual(['t2']);

        // Skipping the replayed track must not push it back onto history,
        // otherwise /previous would replay it forever.
        expect(await player.skipCurrentTrack('user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.memory.trackHistory).toEqual([]);
        expect(await player.playPreviousTrack('user-1')).toBe(
            PlayerResponse.NoPreviousTracks,
        );

        // A normal track is still recorded in history when skipped.
        player.queue.current = makeTrack('t3');
        player.playing = true;
        expect(await player.skipCurrentTrack('user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(player.memory.trackHistory?.map((t) => t.id)).toEqual(['t3']);
    });

    it('scopes stay disconnect guard to the configured stay channel', async () => {
        const { player, destroyPlayerMock } = createGuildAndPlayer();
        player.voice.channelId = 'vc-1';
        expect(await player.setStay(true, 'user-1')).toBe(
            PlayerResponse.Success,
        );

        expect(await player.disconnect('vc-1', 'user-1')).toBe(
            PlayerResponse.FeatureConflict,
        );
        expect(destroyPlayerMock).not.toHaveBeenCalled();

        player.voice.channelId = 'vc-2';
        expect(await player.disconnect('vc-2', 'user-1')).toBe(
            PlayerResponse.Success,
        );
        expect(destroyPlayerMock).toHaveBeenCalledWith('g-1');
    });
});
