import type { QuaverClient } from '#src/lib/QuaverClient';
import type { QuaverNode, QuaverPlayer } from '#src/lib/music';
import type { QuaverSong } from '#src/lib/util';
import type { Snowflake } from 'discord.js';
import type { WebGuildSummaryEntry } from './types';

const GUILD_WIDE_WEB_EVENTS = new Set([
    'stayFeatureUpdate',
    'autoLyricsFeatureUpdate',
    'autoPlayFeatureUpdate',
    'smartQueueFeatureUpdate',
    'gatewayHealthUpdate',
    'mediaHealthUpdate',
    'instancesUpdate',
]);

const SECONDARY_FORWARDABLE_PLAYER_EVENTS = new Set([
    'channelUpdate',
    'filterUpdate',
    'intervalTrackUpdate',
    'loopUpdate',
    'pauseTimeoutUpdate',
    'pauseUpdate',
    'playerDisconnect',
    'queueUpdate',
    'sessionLogUpdate',
    'shuffleUpdate',
    'textChannelUpdate',
    'timeoutUpdate',
    'volumeUpdate',
]);

const SECONDARY_FORWARDABLE_GUILD_EVENTS = new Set([
    'stayFeatureUpdate',
    'smartQueueFeatureUpdate',
]);

const SUMMARY_CHANGING_WEB_EVENTS = new Set([
    'channelUpdate',
    'playerDisconnect',
    'queueUpdate',
]);

export function getGuildWebRoom(guildId: Snowflake): string {
    return `guild:${guildId}`;
}

export function getPlayerWebRoom(
    guildId: Snowflake,
    instanceId: string,
): string {
    return `guild:${guildId}:${instanceId}`;
}

export function isGuildWideWebEvent(event: string): boolean {
    return GUILD_WIDE_WEB_EVENTS.has(event);
}

export function shouldSecondaryForwardWebEvent(event: string): boolean {
    return (
        SECONDARY_FORWARDABLE_PLAYER_EVENTS.has(event) ||
        SECONDARY_FORWARDABLE_GUILD_EVENTS.has(event)
    );
}

export function isSummaryChangingWebEvent(event: string): boolean {
    return SUMMARY_CHANGING_WEB_EVENTS.has(event);
}

export function getLocalGuildPlaybackSummary(
    client: QuaverClient,
    guildId: Snowflake,
): WebGuildSummaryEntry {
    const guild = client.guilds.cache.get(guildId);
    const player = client.music?.players.cache.get(guildId);
    const channel =
        guild?.members.me?.voice.channel ??
        (player?.voice.channelId
            ? guild?.channels.cache.get(player.voice.channelId)
            : undefined);
    const idle = player
        ? !player.queue.current || (!player.playing && !player.paused)
        : true;
    const track =
        !idle && player?.queue.current ? player.queue.current.info.title : '';
    return {
        idle,
        track,
        channelId: channel?.id ?? player?.voice.channelId ?? null,
        channelName: channel?.name ?? null,
    };
}

export function serializeWebPlayerState(
    client: QuaverClient,
    guildId: Snowflake,
    player: QuaverPlayer<QuaverNode> | undefined | null,
    instanceId: string,
): Record<string, unknown> | null {
    if (!player) return null;
    if (player.queue.current) {
        const user = client.users.cache.get(player.queue.current.requesterId);
        player.queue.current.requesterTag = user?.tag;
        player.queue.current.requesterAvatar = user?.avatar;
    }
    return {
        instanceId,
        botUserId: client.user?.id ?? null,
        queue: player.queue.tracks.map((track: QuaverSong): QuaverSong => {
            const user = client.users.cache.get(track.requesterId);
            track.requesterTag = user?.tag;
            track.requesterAvatar = user?.avatar;
            return track;
        }),
        volume: player.volume,
        loop: player.queue.loop.type,
        shuffle: player.memory.shuffle,
        filters: {
            bassboost: player.memory.bassboost,
            nightcore: player.memory.nightcore,
        },
        paused: player.paused,
        playing: {
            track: player.queue.current,
            elapsed: player.position ?? 0,
            duration: player.queue.current
                ? player.queue.current.info.length
                : 0,
            skip: player.memory.skip,
            nothingPlaying:
                !player.queue.current || (!player.playing && !player.paused),
        },
        timeout: player.timeout.standard ? player.timeout.end : false,
        pauseTimeout: player.timeout.pause ? player.timeout.end : false,
        textChannel: player.queue.channel?.name,
        channel: client.guilds.cache.get(guildId)?.members.me?.voice.channel
            ?.name,
        sessionLogs: player.sessionLogs,
    };
}
