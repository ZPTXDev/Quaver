import { MessageOptionsBuilderType } from '#src/lib';
import { data } from '#src/lib/data';
import {
    ContainerBuilder,
    GuildMember,
    PermissionsBitField,
    SeparatorBuilder,
    TextDisplayBuilder,
} from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import {
    acceptableSources,
    Check,
    queryOverrides,
    sourceManagers,
} from '../constants';
import { escapeMarkdownPreservingLinks } from '../markdown';
import {
    buildMessageOptions,
    cleanURIForMarkdown,
    escapeMarkdown,
    formatLavaLyricsResponse,
    formatResponse,
    formatSessionLog,
    getFailedChecks,
    getRequesterStatus,
    getTrackMarkdownLocaleString,
    RequesterStatus,
    searchTracks,
    splitMultipleLinks,
    updateAcceptableSources,
    updateQueryOverrides,
    updateSourceManagers,
} from '../util';

function makeGuildMember(overrides: Record<string, any> = {}): any {
    const member = Object.create(GuildMember.prototype);
    const props: Record<string, any> = {
        id: 'user-1',
        guild: { id: 'guild-1' },
        roles: { cache: new Map<string, unknown>() },
        voice: { channelId: 'vc-1' },
        client: { user: { id: 'bot-1' } },
        ...overrides,
    };
    for (const [key, value] of Object.entries(props)) {
        Object.defineProperty(member, key, {
            value,
            writable: true,
            configurable: true,
            enumerable: true,
        });
    }
    return member;
}

describe('util module', () => {
    afterEach(() => {
        queryOverrides.length = 0;
        sourceManagers.length = 0;
        for (const key of Object.keys(acceptableSources)) {
            delete acceptableSources[key];
        }
        data.guild = null as any;
    });

    describe('getRequesterStatus', () => {
        const makeChannel = (missingPerms: bigint[] = []): any => ({
            client: { user: { id: 'bot-1' } },
            permissionsFor: vi.fn(() => ({
                missing: vi.fn(() => missingPerms),
            })),
        });

        it('returns Requester for bot-requested non-ad autoplay tracks', async () => {
            const track: any = { requesterId: 'bot-1', isAd: false };
            const member = makeGuildMember({ id: 'someone-else' });
            await expect(
                getRequesterStatus(track, member, makeChannel()),
            ).resolves.toBe(RequesterStatus.Requester);
        });

        it('does not treat bot-requested ad track as Requester for another user', async () => {
            data.guild = { get: vi.fn(async () => undefined) } as any;
            const track: any = { requesterId: 'bot-1', isAd: true };
            const member = makeGuildMember({ id: 'someone-else' });
            const status = await getRequesterStatus(
                track,
                member,
                makeChannel([PermissionsBitField.Flags.ManageGuild]),
            );
            expect(status).toBe(RequesterStatus.NotRequester);
        });

        it('returns Requester when member is the track requester', async () => {
            const track: any = { requesterId: 'user-1' };
            const member = makeGuildMember({ id: 'user-1' });
            await expect(
                getRequesterStatus(track, member, makeChannel()),
            ).resolves.toBe(RequesterStatus.Requester);
        });

        it('does not throw when the player has no bound text channel', async () => {
            const track: any = { requesterId: 'user-1' };
            const member = makeGuildMember({ id: 'user-1' });
            await expect(
                getRequesterStatus(track, member, undefined as any),
            ).resolves.toBe(RequesterStatus.Requester);
        });

        it('returns NotRequester for a non-requester when the channel is missing', async () => {
            data.guild = { get: vi.fn(async () => undefined) } as any;
            const track: any = { requesterId: 'other' };
            const member = makeGuildMember({ id: 'regular-user' });
            await expect(
                getRequesterStatus(track, member, undefined as any),
            ).resolves.toBe(RequesterStatus.NotRequester);
        });

        it('returns ManagerBypass for a manager when the channel is missing', async () => {
            data.guild = { get: vi.fn(async () => undefined) } as any;
            testSettings.managers = ['manager-1'];
            const track: any = { requesterId: 'other' };
            const member = makeGuildMember({ id: 'manager-1' });
            await expect(
                getRequesterStatus(track, member, undefined as any),
            ).resolves.toBe(RequesterStatus.ManagerBypass);
        });

        it('returns RoleBypass when member holds guild DJ role', async () => {
            data.guild = { get: vi.fn(async () => 'dj-role-1') } as any;
            const track: any = { requesterId: 'other' };
            const member = makeGuildMember({
                id: 'user-1',
                roles: { cache: new Set(['dj-role-1']) },
            });
            await expect(
                getRequesterStatus(track, member, makeChannel()),
            ).resolves.toBe(RequesterStatus.RoleBypass);
        });

        it('returns PermissionBypass when member has ManageGuild permission', async () => {
            data.guild = { get: vi.fn(async () => undefined) } as any;
            const track: any = { requesterId: 'other' };
            const member = makeGuildMember({ id: 'user-1' });
            await expect(
                getRequesterStatus(track, member, makeChannel([])),
            ).resolves.toBe(RequesterStatus.PermissionBypass);
        });

        it('returns ManagerBypass when member is configured in settings.managers', async () => {
            data.guild = { get: vi.fn(async () => undefined) } as any;
            testSettings.managers = ['manager-1'];
            const track: any = { requesterId: 'other' };
            const member = makeGuildMember({ id: 'manager-1' });
            await expect(
                getRequesterStatus(
                    track,
                    member,
                    makeChannel([PermissionsBitField.Flags.ManageGuild]),
                ),
            ).resolves.toBe(RequesterStatus.ManagerBypass);
        });

        it('returns NotRequester when user lacks requester ownership and bypasses', async () => {
            data.guild = { get: vi.fn(async () => undefined) } as any;
            const track: any = { requesterId: 'other' };
            const member = makeGuildMember({ id: 'regular-user' });
            await expect(
                getRequesterStatus(
                    track,
                    member,
                    makeChannel([PermissionsBitField.Flags.ManageGuild]),
                ),
            ).resolves.toBe(RequesterStatus.NotRequester);
        });
    });

    describe('getFailedChecks', () => {
        it('handles undefined checks safely', async () => {
            const member = makeGuildMember();
            await expect(
                getFailedChecks(undefined as any, 'g1', member),
            ).resolves.toEqual([]);
        });

        it('detects GuildOnly and ActiveSession failures without guildId', async () => {
            const member = makeGuildMember();
            const failed = await getFailedChecks(
                [Check.GuildOnly, Check.ActiveSession],
                '' as any,
                member,
            );
            expect(failed).toEqual([Check.GuildOnly, Check.ActiveSession]);
        });

        it('detects missing active player for ActiveSession', async () => {
            const fetch = vi.fn(async () => null);
            const member = makeGuildMember({
                client: { music: { players: { fetch } } },
            });
            const failed = await getFailedChecks(
                [Check.ActiveSession],
                'g1',
                member,
            );
            expect(failed).toEqual([Check.ActiveSession]);
            expect(fetch).toHaveBeenCalledWith('g1');
        });

        it('detects InVoice failure for non-GuildMember or disconnected member', async () => {
            const nonMember: any = { voice: { channelId: 'vc-1' } };
            await expect(
                getFailedChecks([Check.InVoice], 'g1', nonMember),
            ).resolves.toEqual([Check.InVoice]);

            const disconnected = makeGuildMember({ voice: { channelId: null } });
            await expect(
                getFailedChecks([Check.InVoice], 'g1', disconnected),
            ).resolves.toEqual([Check.InVoice]);
        });

        it('validates InSessionVoice and InteractionStarter', async () => {
            const fetch = vi.fn(async () => ({ voice: { channelId: 'vc-2' } }));
            const member = makeGuildMember({
                id: 'u-1',
                voice: { channelId: 'vc-1' },
                client: { music: { players: { fetch } } },
            });
            const interaction: any = {
                message: { interactionMetadata: { user: { id: 'starter-2' } } },
            };
            const failed = await getFailedChecks(
                [Check.InSessionVoice, Check.InteractionStarter],
                'g1',
                member,
                interaction,
            );
            expect(failed).toEqual([
                Check.InSessionVoice,
                Check.InteractionStarter,
            ]);

            fetch.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
            interaction.message.interactionMetadata.user.id = 'u-1';
            await expect(
                getFailedChecks(
                    [
                        Check.ActiveSession,
                        Check.InSessionVoice,
                        Check.InteractionStarter,
                    ],
                    'g1',
                    member,
                    interaction,
                ),
            ).resolves.toEqual([Check.ActiveSession]);

            fetch.mockResolvedValueOnce({ voice: { channelId: 'vc-1' } });
            await expect(
                getFailedChecks([Check.InSessionVoice], 'g1', member),
            ).resolves.toEqual([]);
        });
    });

    describe('string formatting helpers', () => {
        it('escapes markdown special characters', () => {
            expect(escapeMarkdown('*_~`|\\normal')).toBe(
                '\\*\\_\\~\\`\\|\\\\normal',
            );
        });

        it('escapes markdown outside masked links and leaves link labels untouched', () => {
            expect(
                escapeMarkdownPreservingLinks(
                    '[*NSYNC - It\'s Gonna Be Me](https://www.deezer.com/track/632488)',
                ),
            ).toBe(
                '[*NSYNC - It\'s Gonna Be Me](https://www.deezer.com/track/632488)',
            );
            expect(
                escapeMarkdownPreservingLinks(
                    '*bold* [*NSYNC](https://x.com) _text_',
                ),
            ).toBe('\\*bold\\* [*NSYNC](https://x.com) \\_text\\_');
            expect(
                escapeMarkdownPreservingLinks(
                    '[one](https://x.com/a~~b) and [two](https://x.com/a**b)',
                ),
            ).toBe(
                '[one](https://x.com/a~~b) and [two](https://x.com/a**b)',
            );
            expect(
                escapeMarkdownPreservingLinks(
                    '[a](https://x.com/a_b) *x* [b](https://x.com/b)',
                ),
            ).toBe(
                '[a](https://x.com/a_b) \\*x\\* [b](https://x.com/b)',
            );
            expect(
                escapeMarkdownPreservingLinks(
                    '[foo [bar]](https://en.wikipedia.org/wiki/Foo_(bar))',
                ),
            ).toBe(
                '[foo [bar]](https://en.wikipedia.org/wiki/Foo_(bar))',
            );
            expect(
                escapeMarkdownPreservingLinks(
                    '[foo](https://x.com/a(b(c)))',
                ),
            ).toBe('[foo](https://x.com/a(b(c)))');
            expect(
                escapeMarkdownPreservingLinks('plain [not a link] text'),
            ).toBe('plain [not a link] text');
            expect(
                escapeMarkdownPreservingLinks(
                    '[not a link\n*bold*](https://x.com)',
                ),
            ).toBe('[not a link\n\\*bold\\*](https://x.com)');
            expect(
                escapeMarkdownPreservingLinks(
                    '[label\\\n*bold*](https://x.com)',
                ),
            ).toBe('[label\\\\\n\\*bold\\*](https://x.com)');
            expect(
                escapeMarkdownPreservingLinks(
                    '[*NSYNC - Track\\](https://x.com)',
                ),
            ).toBe('[*NSYNC - Track\\](https://x.com)');
            expect(
                escapeMarkdownPreservingLinks('[*foo*](bar)'),
            ).toBe('[\\*foo\\*](bar)');
            expect(
                escapeMarkdownPreservingLinks('[*foo*]()'),
            ).toBe('[\\*foo\\*]()');
            expect(
                escapeMarkdownPreservingLinks(
                    '[*foo*](https://x.com *bar*)',
                ),
            ).toBe('[\\*foo\\*](https://x.com \\*bar\\*)');
            expect(
                escapeMarkdownPreservingLinks('[](https://x.com)'),
            ).toBe('[](https://x.com)');
        });

        it('formats text, timed, and invalid lyrics responses', () => {
            expect(formatResponse({ type: 'text', text: '*Line* _1_' })).toBe(
                '\\*Line\\* \\_1\\_',
            );
            const timed = {
                type: 'timed' as const,
                lines: [
                    { line: 'Intro', range: { start: 0, end: 1000 } },
                    { line: 'Verse *1*', range: { start: 1000, end: 3000 } },
                    { line: 'Chorus', range: { start: 3000, end: 5000 } },
                ],
                track: {},
            };
            expect(formatResponse(timed, { position: 1500 } as any)).toBe(
                'Intro\n**__Verse \\*1\\*__**\nChorus',
            );
            expect(formatResponse(timed)).toBe('Intro\nVerse \\*1\\*\nChorus');
            const err = formatResponse({ type: 'unknown' as any, track: {} });
            expect(err).toBeInstanceOf(Error);
            expect((err as Error).message).toBe('No results');
        });

        it('formats LavaLyricsResponse preferring text and handling durations', () => {
            const emptyErr = formatLavaLyricsResponse({
                sourceName: 's',
                provider: 'p',
                lines: [],
                text: '',
                plugin: {},
            });
            expect(emptyErr).toBeInstanceOf(Error);

            expect(
                formatLavaLyricsResponse({
                    sourceName: 's',
                    provider: 'p',
                    lines: [{ timestamp: 0, line: 'ignored', plugin: {} }],
                    text: 'Plain *Lyrics*',
                    plugin: {},
                }),
            ).toBe('Plain \\*Lyrics\\*');

            const timedOut = formatLavaLyricsResponse(
                {
                    sourceName: 's',
                    provider: 'p',
                    lines: [
                        {
                            timestamp: 0,
                            duration: 1000,
                            line: 'First',
                            plugin: {},
                        },
                        {
                            timestamp: 1000,
                            duration: 1000,
                            line: 'Second',
                            plugin: {},
                        },
                        { timestamp: 2500, line: 'NoDuration', plugin: {} },
                    ],
                    text: '',
                    plugin: {},
                },
                { position: 3000 } as any,
            );
            expect(timedOut).toBe('First\nSecond\n**__NoDuration__**');
        });

        it('cleans HTTP/HTTPS URIs for markdown and leaves others unchanged', () => {
            expect(cleanURIForMarkdown('https://example.com/')).toBe(
                'example.com',
            );
            expect(cleanURIForMarkdown('http://example.com/path')).toBe(
                'example.com/path',
            );
            expect(cleanURIForMarkdown('ftp://example.com')).toBe(
                'ftp://example.com',
            );
            expect(cleanURIForMarkdown('plain-text')).toBe('plain-text');
        });

        it('formats track markdown locale string with optional artist', () => {
            const baseTrack: any = {
                info: {
                    title: 'Track Title',
                    author: 'Artist Name',
                    uri: 'https://example.com/watch?v=1',
                },
            };
            expect(getTrackMarkdownLocaleString(baseTrack)).toBe(
                '[Track Title](https://example.com/watch?v=1)',
            );
            expect(getTrackMarkdownLocaleString(baseTrack, true)).toBe(
                '[Artist Name - Track Title](https://example.com/watch?v=1)',
            );
            expect(
                getTrackMarkdownLocaleString(
                    {
                        info: {
                            title: 'https://example.com/raw',
                            author: 'Artist',
                            uri: 'https://example.com/raw',
                        },
                    } as any,
                    true,
                ),
            ).toBe('https://example.com/raw');
        });

        it('splits multiple HTTP(S) URLs only when separated exclusively by whitespace', () => {
            expect(
                splitMultipleLinks(
                    'https://youtu.be/a   http://example.com/b',
                ),
            ).toEqual(['https://youtu.be/a', 'http://example.com/b']);
            expect(splitMultipleLinks('https://youtu.be/a')).toEqual([
                'https://youtu.be/a',
            ]);
            expect(
                splitMultipleLinks(
                    'play https://youtu.be/a https://youtu.be/b',
                ),
            ).toEqual(['play https://youtu.be/a https://youtu.be/b']);
        });
    });

    describe('buildMessageOptions', () => {
        it('wraps string inputs in styled ContainerBuilder and handles defaults', () => {
            const res = buildMessageOptions('Hello world', {
                type: MessageOptionsBuilderType.Success,
            });
            expect(res.files).toEqual([]);
            expect(res.components).toHaveLength(1);
            const json = (res.components![0] as ContainerBuilder).toJSON();
            expect(json.accent_color).toBeTypeOf('number');
        });

        it('preserves existing container accent color, sets missing accent color, and retains extra components/files', () => {
            const uncolored = new ContainerBuilder().addTextDisplayComponents(
                new TextDisplayBuilder().setContent('One'),
            );
            const colored = new ContainerBuilder()
                .setAccentColor(0x123456)
                .addTextDisplayComponents(
                    new TextDisplayBuilder().setContent('Two'),
                );
            const separator = new SeparatorBuilder();
            const extraRow = new SeparatorBuilder();
            const fakeFile: any = { name: 'test.txt' };

            const res = buildMessageOptions([uncolored, colored, separator], {
                type: MessageOptionsBuilderType.Error,
                components: [extraRow],
                files: [fakeFile],
            });
            expect(res.components).toHaveLength(4);
            expect(res.files).toEqual([fakeFile]);
            expect(uncolored.toJSON().accent_color).not.toBe(0x123456);
            expect(colored.toJSON().accent_color).toBe(0x123456);
        });
    });

    describe('source registry mutators and searchTracks', () => {
        it('updates queryOverrides, sourceManagers, and acceptableSources', () => {
            updateQueryOverrides([
                'quavermusic',
                'http',
                'spotify',
                'applemusic',
                'deezer',
                'yandexmusic',
                'flowery-tts',
                'vkmusic',
                'tidal',
                'youtube',
                'soundcloud',
            ]);
            expect(queryOverrides).toEqual([
                'qmsearch:',
                'https://',
                'http://',
                'spsearch:',
                'sprec:',
                'amsearch:',
                'dzsearch:',
                'dzisrc:',
                'dzrec:',
                'ymsearch:',
                'ymrec:',
                'ftts://',
                'vksearch:',
                'vkrec:',
                'tdsearch:',
                'tdrec:',
                'ytsearch:',
                'ytmsearch:',
                'scsearch:',
            ]);

            updateSourceManagers(['youtube', 'spotify']);
            expect(sourceManagers).toEqual(['youtube', 'spotify']);

            updateAcceptableSources({ youtube: 'ytsearch:', spotify: 'spsearch:' });
            expect(acceptableSources).toEqual({
                youtube: 'ytsearch:',
                spotify: 'spsearch:',
            });
        });

        it('uses direct loadTracks when query matches queryOverrides', async () => {
            updateQueryOverrides(['http']);
            const expected = { loadType: 'track', data: { encoded: 'x' } };
            const loadTracks = vi.fn(async () => expected);
            const client: any = { music: { api: { loadTracks } } };
            const guild: any = { settings: { get: vi.fn() } };

            const result = await searchTracks(
                client,
                guild,
                'https://example.com/song',
            );
            expect(result).toBe(expected);
            expect(loadTracks).toHaveBeenCalledWith('https://example.com/song');
        });

        it('returns immediately on playlist or single track match', async () => {
            updateAcceptableSources({ youtube: 'ytsearch:', spotify: 'spsearch:' });
            const playlist = {
                loadType: 'playlist',
                data: { tracks: [{ encoded: 'a' }] },
            };
            const loadTracks = vi.fn(async () => playlist);
            const client: any = { music: { api: { loadTracks } } };
            const guild: any = { settings: { get: vi.fn(async () => 'spotify') } };

            expect(await searchTracks(client, guild, 'my query')).toBe(
                playlist,
            );
            expect(loadTracks).toHaveBeenCalledWith('spsearch:my query');
            expect(loadTracks).toHaveBeenCalledTimes(1);

            const singleTrack = { loadType: 'track', data: { encoded: 'b' } };
            loadTracks.mockResolvedValueOnce(singleTrack);
            expect(await searchTracks(client, guild, 'another')).toBe(
                singleTrack,
            );
        });

        it('combines search results across up to 3 sources preserving source priority and ignoring source errors', async () => {
            updateAcceptableSources({
                src1: 's1:',
                src2: 's2:',
                src3: 's3:',
                src4: 's4:',
            });
            const loadTracks = vi.fn(async (q: string) => {
                if (q.startsWith('s2:')) {
                    return {
                        loadType: 'search',
                        data: [{ encoded: '2a' }, { encoded: '2b' }],
                    };
                }
                if (q.startsWith('s1:')) {
                    throw new Error('src1 failed');
                }
                return { loadType: 'search', data: [{ encoded: '3a' }] };
            });
            const client: any = { music: { api: { loadTracks } } };
            const guild: any = { settings: { get: vi.fn(async () => 'src2') } };

            const combined = await searchTracks(client, guild, 'song');
            expect(loadTracks).toHaveBeenCalledTimes(3);
            expect(loadTracks).toHaveBeenNthCalledWith(1, 's2:song');
            expect(loadTracks).toHaveBeenNthCalledWith(2, 's1:song');
            expect(loadTracks).toHaveBeenNthCalledWith(3, 's3:song');
            expect(combined).toEqual({
                loadType: 'search',
                data: [{ encoded: '2a' }, { encoded: '2b' }, { encoded: '3a' }],
            });
        });

        it('falls back to lastResult or synthetic error when no tracks are found', async () => {
            updateAcceptableSources({ youtube: 'ytsearch:' });
            const emptyRes = { loadType: 'empty', data: {} };
            const loadTracks = vi.fn(async () => emptyRes);
            const client: any = { music: { api: { loadTracks } } };
            const guild: any = { settings: { get: vi.fn(async () => undefined) } };

            expect(await searchTracks(client, guild, 'nothing')).toBe(emptyRes);

            loadTracks.mockRejectedValueOnce(new Error('network down'));
            const errRes = await searchTracks(client, guild, 'nothing');
            expect(errRes.loadType).toBe('error');
        });
    });

    describe('formatSessionLog', () => {
        it('formats userId, userTag, and bot default actor displays with ENABLED/DISABLED/LOOP details', () => {
            const locale = vi.fn((key: string, ...args: string[]) => {
                if (key === 'CMD.SESSIONLOGS.MISC.ENABLED') return 'Enabled';
                if (key === 'CMD.LOOP.OPTION.TYPE.OPTION.SONG') return 'Song';
                return `${key}:${args.join('|')}`;
            });

            expect(
                formatSessionLog(
                    {
                        timestamp: 10000,
                        action: 'SHUFFLE',
                        userId: 'u1',
                        userTag: 'User#1',
                        details: 'ENABLED',
                    },
                    locale as any,
                ),
            ).toBe(
                '**<t:10:T>** CMD.SESSIONLOGS.MISC.EVENT.SHUFFLE:<@u1>|Enabled',
            );

            expect(
                formatSessionLog(
                    {
                        timestamp: 20000,
                        action: 'LOOP',
                        userId: null,
                        userTag: 'WebUser',
                        details: 'song',
                    },
                    locale as any,
                ),
            ).toBe('**<t:20:T>** CMD.SESSIONLOGS.MISC.EVENT.LOOP:**WebUser**|Song');
        });

        it('falls back gracefully when loop detail or action locale throws', () => {
            const locale = vi.fn((key: string) => {
                if (key.startsWith('CMD.LOOP')) throw new Error('missing loop key');
                throw new Error('missing event key');
            });
            expect(
                formatSessionLog(
                    {
                        timestamp: 5000,
                        action: 'LOOP',
                        userId: null,
                        userTag: null,
                        details: 'queue',
                    },
                    locale as any,
                ),
            ).toBe(
                `**<t:5:T>** <@${testSettings.applicationId}> executed LOOP queue`,
            );
        });
    });
});
