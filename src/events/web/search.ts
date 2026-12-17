import { QuaverGuild } from '#src/lib/guild';
import { type QuaverSong, searchTracks } from '#src/lib/util';
import type { APIGuild, APIUser, Guild, Snowflake } from 'discord.js';
import type { Socket } from 'socket.io';

const MAX_QUERY_LENGTH = 200;
const MAX_SEARCH_RESULTS = 10;
const MAX_CONCURRENT_SEARCHES = 2;
const MAX_SEARCHES_PER_WINDOW = 8;
const SEARCH_WINDOW_MS = 10_000;

type SearchBucket = {
    inFlight: number;
    timestamps: number[];
};

const searchBuckets = new WeakMap<object, SearchBucket>();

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

function acquireSearchBudget(socket: object): boolean {
    const now = Date.now();
    const bucket = searchBuckets.get(socket) ?? { inFlight: 0, timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter(
        (ts): boolean => now - ts < SEARCH_WINDOW_MS,
    );
    if (
        bucket.inFlight >= MAX_CONCURRENT_SEARCHES ||
        bucket.timestamps.length >= MAX_SEARCHES_PER_WINDOW
    ) {
        searchBuckets.set(socket, bucket);
        return false;
    }
    bucket.inFlight += 1;
    bucket.timestamps.push(now);
    searchBuckets.set(socket, bucket);
    return true;
}

function releaseSearchBudget(socket: object): void {
    const bucket = searchBuckets.get(socket);
    if (!bucket) return;
    bucket.inFlight = Math.max(0, bucket.inFlight - 1);
}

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

function formatPlaylistResult(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: any,
): Record<string, unknown> {
    const allTracks = Array.isArray(data?.tracks)
        ? (data.tracks as QuaverSong[])
        : [];
    if (allTracks.length === 0) return { status: 'error-no-results' };
    return {
        status: 'success',
        loadType: 'playlist',
        playlistInfo: {
            name: data.info?.name ?? 'Playlist',
            trackCount: allTracks.length,
        },
        tracks: allTracks
            .slice(0, MAX_SEARCH_RESULTS)
            .map(serializeSearchTrack),
    };
}

function formatSearchResponse(
    result: Awaited<ReturnType<typeof searchTracks>>,
): Record<string, unknown> {
    switch (result.loadType) {
        case 'playlist':
            return formatPlaylistResult(result.data);
        case 'track':
            if (!result.data) return { status: 'error-no-results' };
            return {
                status: 'success',
                loadType: 'track',
                tracks: [serializeSearchTrack(result.data as QuaverSong)],
            };
        case 'search': {
            const found = Array.isArray(result.data)
                ? (result.data as QuaverSong[])
                : [];
            if (found.length === 0) return { status: 'error-no-results' };
            return {
                status: 'success',
                loadType: 'search',
                tracks: found
                    .slice(0, MAX_SEARCH_RESULTS)
                    .map(serializeSearchTrack),
            };
        }
        case 'empty':
            return { status: 'error-no-results' };
        case 'error':
        default:
            return { status: 'error-generic' };
    }
}

async function verifyGuildMember(
    rawGuild: Guild,
    userId: Snowflake,
): Promise<boolean> {
    if (rawGuild.members?.cache?.has(userId)) return true;
    const fetched = await rawGuild.members
        ?.fetch?.(userId)
        .catch((): null => null);
    return Boolean(fetched);
}

export default {
    name: 'search',
    once: false,
    async execute(
        socket: Socket & { guilds?: APIGuild[]; user?: APIUser },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callback: (cb: Record<string, any>) => void,
        guildId: Snowflake,
        query: string,
    ): Promise<void> {
        if (typeof callback !== 'function') return;
        const { client } = await import('#src/main');
        const userId = socket.user?.id;
        if (
            !userId ||
            !socket.guilds?.some((guild): boolean => guild.id === guildId)
        ) {
            return callback({ status: 'error-auth' });
        }
        const rawGuild = client.guilds.cache.get(guildId);
        if (!rawGuild) return callback({ status: 'error-generic' });
        if (!(await verifyGuildMember(rawGuild, userId))) {
            return callback({ status: 'error-auth' });
        }
        const trimmed = typeof query === 'string' ? query.trim() : '';
        if (!trimmed || trimmed.length > MAX_QUERY_LENGTH) {
            return callback({ status: 'error-no-results' });
        }
        if (!acquireSearchBudget(socket)) {
            return callback({ status: 'error-generic' });
        }
        try {
            const guild = await QuaverGuild.wrap(rawGuild);
            const result = await searchTracks(client, guild, trimmed);
            return callback(formatSearchResponse(result));
        } catch {
            return callback({ status: 'error-generic' });
        } finally {
            releaseSearchBudget(socket);
        }
    },
};
