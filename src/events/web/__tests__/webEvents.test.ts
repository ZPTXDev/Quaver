import { data } from '#src/lib/data';
import { PlayerResponse } from '#src/lib/music';
import { Collection, PermissionsBitField } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';

const mockState = vi.hoisted(() => ({
    client: null as any,
    searchTracks: vi.fn(),
    getRequesterStatus: vi.fn(),
    wrapGuild: vi.fn(),
}));

vi.mock('#src/main', () => ({
    get client() {
        return mockState.client;
    },
}));

vi.mock('#src/lib/guild', async (importOriginal) => {
    const actual = (await importOriginal()) as Record<string, unknown>;
    return {
        ...actual,
        QuaverGuild: {
            wrap: (...args: unknown[]) => mockState.wrapGuild(...args),
        },
    };
});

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

import requestEvent from '../request';
import searchEvent from '../search';
import updateEvent, { Response, UpdateItemType } from '../update';
import versionEvent from '../version';
import { RequesterStatus } from '#src/lib/util';

describe('web socket events (search, request, update)', () => {
    let guild: any;
    let player: any;
    let member: any;
    let sendWebUpdate: ReturnType<typeof vi.fn>;
    let prevWebEnabled: boolean;

    beforeEach(() => {
        vi.clearAllMocks();
        prevWebEnabled = testSettings.features.web.enabled;
        testSettings.features.web.enabled = true;
        sendWebUpdate = vi.fn();

        const makeTrack = (id: string, requesterId = 'u-1'): any => ({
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
        });

        player = {
            volume: 80,
            paused: false,
            playing: true,
            position: 12_000,
            timeout: { standard: null, pause: null, end: 0 },
            sessionLogs: [],
            memory: {
                shuffle: false,
                bassboost: false,
                nightcore: false,
                skip: undefined,
                isAdPlaying: false,
                preAdPlaytimeMs: undefined,
                originalQueue: undefined,
            },
            queue: {
                current: makeTrack('curr', 'u-1'),
                tracks: [makeTrack('q1', 'u-1'), makeTrack('q2', 'u-2')],
                loop: { type: 0 },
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
            logSessionEvent: vi.fn(),
            decorateQueue: vi.fn(() => player.queue.tracks),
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
                channel: {
                    id: 'vc-1',
                    members: new Collection([
                        ['u-1', { user: { bot: false } }],
                        ['bot-1', { user: { bot: true } }],
                    ]),
                },
            },
        };

        guild = {
            id: 'g-1',
            members: {
                me: { voice: { channelId: 'vc-1', channel: { name: 'Voice 1' } } },
                fetch: vi.fn(async () => member),
            },
            settings: {
                get: vi.fn(async () => true),
                set: vi.fn(async () => true),
            },
            features: {
                checkWhitelisted: vi.fn(async () => 2),
            },
            sendWebUpdate,
        };

        mockState.wrapGuild.mockResolvedValue(guild);
        mockState.getRequesterStatus.mockResolvedValue(
            RequesterStatus.Requester,
        );
        mockState.client = {
            guilds: { cache: new Collection([['g-1', guild]]) },
            users: { cache: new Collection() },
            io: {
                to: vi.fn(() => ({ emit: sendWebUpdate })),
            },
            music: {
                players: {
                    fetch: vi.fn(async () => player),
                },
            },
        };
        guild.client = mockState.client;

        data.guild = {
            get: vi.fn(async (_gid: string, key: string) =>
                key === 'settings.showartist' ? true : false,
            ),
            set: vi.fn(async () => true),
            unset: vi.fn(async () => true),
        } as any;
    });

    afterEach(() => {
        testSettings.features.web.enabled = prevWebEnabled;
    });

    it('searches tracks and playlists safely via web search event', async () => {
        const cb = vi.fn();
        await searchEvent.execute({ guilds: [] } as any, cb, 'g-1', 'daft punk');
        expect(cb).toHaveBeenCalledWith({ status: 'error-auth' });

        cb.mockClear();
        await searchEvent.execute(
            { guilds: [{ id: 'g-1' }] } as any,
            cb,
            'g-1',
            '   ',
        );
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
        await searchEvent.execute(
            { guilds: [{ id: 'g-1' }] } as any,
            cb,
            'g-1',
            'Get Lucky',
        );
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
            { guilds: [{ id: 'g-1' }] } as any,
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
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Clear,
        });
        expect(cb).toHaveBeenCalledWith({
            status: Response.AuthenticationError,
        });

        // Non-manager cannot disconnect when other humans are in voice
        cb.mockClear();
        member.voice.channel.members = new Collection([
            ['u-1', { user: { bot: false } }],
            ['u-2', { user: { bot: false } }],
        ]);
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Disconnect,
        });
        expect(cb).toHaveBeenCalledWith({
            status: Response.AuthenticationError,
        });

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

        // Successful disconnect with active ad restores preAdPlaytimeMs
        cb.mockClear();
        player.memory.isAdPlaying = true;
        player.memory.preAdPlaytimeMs = 42_000;
        await updateEvent.execute(socket, cb, 'g-1', {
            type: UpdateItemType.Disconnect,
        });
        expect(cb).toHaveBeenCalledWith({ status: Response.Success });
        expect(data.guild.set).toHaveBeenCalledWith(
            'g-1',
            'ads.playtimeMs',
            42_000,
        );
    });
});
