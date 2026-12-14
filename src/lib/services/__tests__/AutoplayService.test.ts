import { acceptableSources } from '#src/lib/util/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import { AutoplayService } from '../AutoplayService';

function makeSong(
    author: string,
    title: string,
    length = 180000,
    isStream = false,
): any {
    return {
        encoded: `${author}:${title}`,
        info: {
            identifier: `${author}-${title}`,
            isSeekable: true,
            author,
            length,
            isStream,
            position: 0,
            title,
            uri: `https://example.com/${encodeURIComponent(title)}`,
            sourceName: 'youtube',
            artworkUrl: null,
            isrc: null,
        },
        pluginInfo: {},
        userData: {},
    };
}

describe('AutoplayService', () => {
    beforeEach(() => {
        acceptableSources.youtube = 'ytsearch:';
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        for (const key of Object.keys(acceptableSources)) {
            delete acceptableSources[key];
        }
    });

    function makeContext(loadTracksImpl: (q: string) => Promise<any>) {
        const client: any = {
            user: { id: 'bot-1' },
            music: { api: { loadTracks: vi.fn(loadTracksImpl) } },
        };
        const guild: any = {
            id: 'guild-1',
            settings: { get: vi.fn(async () => 'youtube') },
        };
        return { client, guild };
    }

    it('generates and deduplicates recommendations via ListenBrainz cleaning artist featuring suffixes', async () => {
        testSettings.features.autoplay.provider = 'listenbrainz';
        testSettings.features.autoplay.listenbrainzToken = 'lb-token';

        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ recording_mbid: 'mbid-1' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => [
                    {
                        recording_mbid: 'm1',
                        artist_credit_name: 'Artist A ft. Guest',
                        recording_name: 'Duplicate Track',
                    },
                    {
                        recording_mbid: 'm2',
                        artist_credit_name: 'Artist B feat. Singer [feat. Extra]',
                        recording_name: 'Song Two',
                    },
                    {
                        recording_mbid: 'm3',
                        artist_credit_name: 'Artist B feat. Singer [feat. Extra]',
                        recording_name: 'Song Two',
                    },
                    {
                        recording_mbid: 'm4',
                        artist_credit_name: undefined,
                        recording_name: undefined,
                    },
                    {
                        recording_mbid: 'm5',
                        artist_credit_name: 'ErrArtist',
                        recording_name: 'ErrSong',
                    },
                    {
                        recording_mbid: 'm6',
                        artist_credit_name: 'Ok3',
                        recording_name: 'T3',
                    },
                    {
                        recording_mbid: 'm7',
                        artist_credit_name: 'Ok4',
                        recording_name: 'T4',
                    },
                    {
                        recording_mbid: 'm8',
                        artist_credit_name: 'Ok5',
                        recording_name: 'T5',
                    },
                    {
                        recording_mbid: 'm9',
                        artist_credit_name: 'Ok6',
                        recording_name: 'T6',
                    },
                ],
            });
        vi.stubGlobal('fetch', fetchMock);

        const { client, guild } = makeContext(async (q) => {
            if (q.includes('ErrSong')) {
                throw new Error('search failed');
            }
            if (q.includes('Unknown Track')) {
                return {
                    loadType: 'track',
                    data: makeSong('Unknown Artist', 'Unknown Track'),
                };
            }
            return {
                loadType: 'search',
                data: [makeSong('Res', q.replace('ytsearch:', ''))],
            };
        });

        const seed = makeSong('SeedArtist', 'SeedTrack');
        const recent = [makeSong('Artist A ft. Guest', 'Duplicate Track')];

        const tracks = await AutoplayService.generateRecommendations(
            client,
            guild,
            seed,
            recent,
        );

        expect(tracks).toHaveLength(5);
        expect(tracks[0].requesterId).toBe('bot-1');
        expect(tracks[0].id).toBeTypeOf('string');
        expect(client.music.api.loadTracks).toHaveBeenCalledWith(
            'ytsearch:Artist B Singer Song Two',
        );
    });

    it('falls back to artist-based search when ListenBrainz fails, lacks token, or yields unresolved tracks', async () => {
        testSettings.features.autoplay.provider = 'listenbrainz';
        testSettings.features.autoplay.listenbrainzToken = '';

        const { client, guild } = makeContext(async () => ({
            loadType: 'search',
            data: [
                makeSong('SeedArtist', 'Too Short', 30000),
                makeSong('SeedArtist', 'Too Long', 950000),
                makeSong('SeedArtist', 'Valid Edge Min', 60000),
                makeSong('SeedArtist', 'Valid Edge Max', 900000),
                makeSong('SeedArtist', 'SeedSong', 180000),
            ],
        }));

        const seed = makeSong('SeedArtist', 'SeedSong');
        const fallbackTracks = await AutoplayService.generateRecommendations(
            client,
            guild,
            seed,
            [seed],
        );
        expect(fallbackTracks.map((t) => t.info.title)).toEqual([
            'Valid Edge Min',
            'Valid Edge Max',
        ]);

        testSettings.features.autoplay.listenbrainzToken = 'tok';
        vi.stubGlobal(
            'fetch',
            vi
                .fn()
                .mockResolvedValueOnce({ ok: false, status: 500 })
                .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ recording_mbid: 'm1' }),
                })
                .mockResolvedValueOnce({ ok: false, status: 503 }),
        );
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed, [
                seed,
            ]),
        ).resolves.toHaveLength(2);
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed, [
                seed,
            ]),
        ).resolves.toHaveLength(2);
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed, [
                seed,
            ]),
        ).resolves.toHaveLength(2);
    });

    it('supports Last.fm recommendations and handles errors, unresolvable tracks, and outer fallback catch', async () => {
        testSettings.features.autoplay.provider = 'lastfm';
        testSettings.features.autoplay.lastfmApiKey = 'lfm-key';

        const fetchMock = vi.fn().mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                similartracks: {
                    track: [{ name: 'Similar 1', artist: { name: 'LfmArtist' } }],
                },
            }),
        });
        vi.stubGlobal('fetch', fetchMock);

        const { client, guild } = makeContext(async () => ({
            loadType: 'search',
            data: [makeSong('LfmArtist', 'Similar 1')],
        }));
        const seed = makeSong('LfmSeed', 'Track');
        const res = await AutoplayService.generateRecommendations(
            client,
            guild,
            seed,
        );
        expect(res).toHaveLength(1);
        expect(res[0].info.title).toBe('Similar 1');

        testSettings.features.autoplay.lastfmApiKey = '';
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed),
        ).resolves.toHaveLength(1);

        testSettings.features.autoplay.lastfmApiKey = 'lfm-key';
        fetchMock
            .mockResolvedValueOnce({ ok: false, status: 404 })
            .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
            .mockRejectedValueOnce(new Error('network error'));

        await expect(
            AutoplayService.generateRecommendations(client, guild, seed),
        ).resolves.toHaveLength(1);
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed),
        ).resolves.toHaveLength(1);
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed),
        ).resolves.toHaveLength(1);

        const spyErr = vi
            .spyOn(AutoplayService as any, 'getListenBrainzRecommendations')
            .mockRejectedValueOnce(new Error('outer boom'));
        testSettings.features.autoplay.provider = 'listenbrainz';
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed),
        ).resolves.toHaveLength(1);
        spyErr.mockRestore();

        vi.spyOn(AutoplayService as any, 'getLastFmRecommendations').mockRejectedValueOnce(
            new Error('outer boom 2'),
        );
        vi.spyOn(
            AutoplayService as any,
            'getArtistBasedRecommendations',
        ).mockRejectedValueOnce(new Error('fallback failed'));
        testSettings.features.autoplay.provider = 'lastfm';
        await expect(
            AutoplayService.generateRecommendations(client, guild, seed),
        ).resolves.toEqual([]);
    });

    it('checks track suitability boundaries accurately', () => {
        expect(
            AutoplayService.isTrackSuitable(makeSong('a', 'stream', 200000, true)),
        ).toBe(false);
        expect(
            AutoplayService.isTrackSuitable(makeSong('a', 'short', 59999)),
        ).toBe(false);
        expect(
            AutoplayService.isTrackSuitable(makeSong('a', 'exactMin', 60000)),
        ).toBe(true);
        expect(
            AutoplayService.isTrackSuitable(makeSong('a', 'exactMax', 900000)),
        ).toBe(true);
        expect(
            AutoplayService.isTrackSuitable(makeSong('a', 'long', 900001)),
        ).toBe(false);
    });
});
