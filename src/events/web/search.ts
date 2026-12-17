import { QuaverGuild } from '#src/lib/guild';
import { type QuaverSong, searchTracks } from '#src/lib/util';
import type { APIGuild, Snowflake } from 'discord.js';
import type { Socket } from 'socket.io';

const MAX_QUERY_LENGTH = 200;
const MAX_SEARCH_RESULTS = 10;

export type WebSearchTrack = {
    title: string;
    author: string;
    uri: string;
    artworkUrl: string | null;
    length: number;
    isStream: boolean;
    sourceName: string;
    albumName: string | null;
};

function serializeSearchTrack(track: QuaverSong): WebSearchTrack {
    return {
        title: track.info.title,
        author: track.info.author,
        uri: track.info.uri ?? '',
        artworkUrl: track.info.artworkUrl ?? null,
        length: track.info.length ?? 0,
        isStream: Boolean(track.info.isStream),
        sourceName: track.info.sourceName ?? '',
        albumName: track.pluginInfo?.albumName ?? null,
    };
}

export default {
    name: 'search',
    once: false,
    async execute(
        socket: Socket & { guilds?: APIGuild[] },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callback: (cb: Record<string, any>) => void,
        guildId: Snowflake,
        query: string,
    ): Promise<void> {
        if (typeof callback !== 'function') return;
        const { client } = await import('#src/main');
        if (!socket.guilds) return callback({ status: 'error-auth' });
        if (!socket.guilds.find((guild): boolean => guild.id === guildId)) {
            return callback({ status: 'error-auth' });
        }
        const rawGuild = client.guilds.cache.get(guildId);
        if (!rawGuild) {
            return callback({ status: 'error-generic' });
        }
        if (typeof query !== 'string') {
            return callback({ status: 'error-no-results' });
        }
        const trimmed = query.trim();
        if (!trimmed || trimmed.length > MAX_QUERY_LENGTH) {
            return callback({ status: 'error-no-results' });
        }
        try {
            const guild = await QuaverGuild.wrap(rawGuild);
            const result = await searchTracks(client, guild, trimmed);
            switch (result.loadType) {
                case 'playlist': {
                    const allTracks = Array.isArray(result.data?.tracks)
                        ? (result.data.tracks as QuaverSong[])
                        : [];
                    if (allTracks.length === 0) {
                        return callback({ status: 'error-no-results' });
                    }
                    return callback({
                        status: 'success',
                        loadType: 'playlist',
                        playlistInfo: {
                            name: result.data.info?.name ?? 'Playlist',
                            trackCount: allTracks.length,
                        },
                        tracks: allTracks
                            .slice(0, MAX_SEARCH_RESULTS)
                            .map(serializeSearchTrack),
                    });
                }
                case 'track': {
                    if (!result.data) {
                        return callback({ status: 'error-no-results' });
                    }
                    return callback({
                        status: 'success',
                        loadType: 'track',
                        tracks: [serializeSearchTrack(result.data as QuaverSong)],
                    });
                }
                case 'search': {
                    const found = Array.isArray(result.data)
                        ? (result.data as QuaverSong[])
                        : [];
                    if (found.length === 0) {
                        return callback({ status: 'error-no-results' });
                    }
                    return callback({
                        status: 'success',
                        loadType: 'search',
                        tracks: found
                            .slice(0, MAX_SEARCH_RESULTS)
                            .map(serializeSearchTrack),
                    });
                }
                case 'empty':
                    return callback({ status: 'error-no-results' });
                case 'error':
                default:
                    return callback({ status: 'error-generic' });
            }
        } catch {
            return callback({ status: 'error-generic' });
        }
    },
};
