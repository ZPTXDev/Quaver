import { data } from '#src/lib/data';
import { QuaverGuild, WhitelistStatus } from '#src/lib/guild';
import { PlayerResponse } from '#src/lib/music';
import {
    Check,
    getFailedChecks,
    getRequesterStatus,
    type QuaverChannels,
    type QuaverSong,
    RequesterStatus,
    searchTracks,
    settings,
} from '#src/lib/util';
import {
    type APIGuild,
    type APIUser,
    GuildMember,
    PermissionsBitField,
    type Snowflake,
} from 'discord.js';
import type { Socket } from 'socket.io';

export default {
    name: 'update',
    once: false,
    async execute(
        socket: Socket & { guilds: APIGuild[]; user: APIUser },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callback: (cb: Record<string, any>) => void,
        guildId: Snowflake,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        item: { type: UpdateItemType; value?: any },
    ): Promise<void> {
        const { client } = await import('#src/main');
        if (!socket.guilds) {
            return callback({ status: Response.AuthenticationError });
        }
        if (!socket.guilds.find((guild): boolean => guild.id === guildId)) {
            return callback({ status: Response.AuthenticationError });
        }
        const guild = await QuaverGuild.wrap(client.guilds.cache.get(guildId));
        if (
            ![
                UpdateItemType.StayFeature,
                UpdateItemType.AutoLyricsFeature,
                UpdateItemType.AutoPlayFeature,
                UpdateItemType.SmartQueueFeature,
                UpdateItemType.Add,
            ].includes(item.type) &&
            (await guild?.members.fetch(socket.user.id))?.voice.channelId !==
                guild.members.me.voice.channelId
        ) {
            return callback({ status: Response.ChannelMismatchError });
        }
        const actor = {
            id: socket.user.id,
            tag: socket.user.username,
        };
        switch (item.type) {
            case UpdateItemType.Add: {
                const member = await guild.members.fetch(socket.user.id);
                const compatible = await guild.checkPlayerCompatibility({
                    member: member as GuildMember,
                    runChecks: true,
                    webResponse: true,
                });
                if (compatible !== Response.Success)
                    return callback({ status: compatible });
                const query = item.value;
                let tracks: QuaverSong[];
                const result = await searchTracks(client, guild, query);
                switch (result.loadType) {
                    case 'playlist':
                        tracks = [
                            ...result.data.tracks.map(
                                (t: QuaverSong): QuaverSong => {
                                    t.requesterId = socket.user.id;
                                    t.id = crypto.randomUUID();
                                    return t;
                                },
                            ),
                        ];
                        break;
                    case 'track':
                    case 'search': {
                        const track: QuaverSong =
                            result.loadType === 'search'
                                ? result.data[0]
                                : result.data;
                        if (!track) {
                            return callback({
                                status: Response.NoResultsError,
                            });
                        }
                        track.requesterId = socket.user.id;
                        track.id = crypto.randomUUID();
                        tracks = [track];
                        break;
                    }
                    case 'empty':
                        return callback({
                            status: Response.NoResultsError,
                        });
                    case 'error':
                    default:
                        return callback({ status: Response.GenericError });
                }
                const player = await guild.getPlayer({
                    textChannel: member.voice.channel as QuaverChannels,
                    voiceChannelId: member.voice.channelId,
                });
                if (!player) {
                    return callback({ status: Response.GenericError });
                }
                const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
                await player.addTracksToQueue(tracks, socket.user.id, false, showArtist);
                guild.sendWebUpdate('queueUpdate', player.decorateQueue());
                break;
            }
            case UpdateItemType.Loop: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                await player.setLoopMode(item.value, actor);
                break;
            }
            case UpdateItemType.Volume: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const response = await player.setVolumeTo(item.value, actor);
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Unmute: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const response = await player.unmute(actor);
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Paused: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const response = await player.setPause(item.value, actor);
                if (response === PlayerResponse.AdPlaying) {
                    return callback({ status: Response.AdPlayingError });
                }
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Skip: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const requesterStatus = await getRequesterStatus(
                    player.queue.current,
                    (await guild.members.fetch(socket.user.id)) as GuildMember,
                    player.queue.channel,
                );
                if (requesterStatus !== RequesterStatus.NotRequester) {
                    const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
                    const response = await player.skipCurrentTrack(actor, showArtist);
                    if (response !== PlayerResponse.Success) {
                        return callback({ status: Response.GenericError });
                    }
                    break;
                }
                const skip = player.memory.skip ?? {
                    required: Math.ceil(
                        (
                            await guild.members.fetchMe()
                        ).voice.channel.members.filter(
                            (m): boolean => !m.user.bot,
                        ).size / 2,
                    ),
                    users: [],
                };
                if (skip.users.includes(socket.user.id)) {
                    return callback({ status: Response.GenericError });
                }
                skip.users.push(socket.user.id);
                if (skip.users.length >= skip.required) {
                    const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
                    const response = await player.skipCurrentTrack(actor, showArtist);
                    if (response !== PlayerResponse.Success) {
                        return callback({ status: Response.GenericError });
                    }
                    break;
                }
                player.memory.skip = skip;
                break;
            }
            case UpdateItemType.Previous: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const requesterStatus = await getRequesterStatus(
                    player.queue.current,
                    (await guild.members.fetch(socket.user.id)) as GuildMember,
                    player.queue.channel,
                );
                if (requesterStatus === RequesterStatus.NotRequester) {
                    return callback({ status: Response.AuthenticationError });
                }
                const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
                const response = await player.playPreviousTrack(actor, showArtist);
                if (response === PlayerResponse.AdPlaying) {
                    return callback({ status: Response.AdPlayingError });
                }
                if (response === PlayerResponse.NoPreviousTracks) {
                    return callback({ status: Response.NoPreviousTracksError });
                }
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Bassboost: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                await player.setBassboost(item.value, false, actor);
                break;
            }
            case UpdateItemType.Nightcore: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                await player.setNightcore(item.value, false, actor);
                break;
            }
            case UpdateItemType.Seek: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const requesterStatus = await getRequesterStatus(
                    player.queue.current,
                    (await client.guilds.cache
                        .get(guildId)
                        .members.fetch(socket.user.id)) as GuildMember,
                    player.queue.channel,
                );
                if (requesterStatus === RequesterStatus.NotRequester) {
                    return callback({ status: Response.AuthenticationError });
                }
                const response = await player.seekTo(item.value, actor);
                if (response === PlayerResponse.AdPlaying) {
                    return callback({ status: Response.AdPlayingError });
                }
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Remove: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const track = player.queue.tracks[item.value];
                if (!track) return callback({ status: Response.GenericError });
                const requesterStatus = await getRequesterStatus(
                    player.queue.tracks[item.value],
                    (await client.guilds.cache
                        .get(guildId)
                        .members.fetch(socket.user.id)) as GuildMember,
                    player.queue.channel,
                );
                if (requesterStatus === RequesterStatus.NotRequester) {
                    return callback({ status: Response.AuthenticationError });
                }
                const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
                const response = await player.removeQueuedTrack(
                    item.value + 1,
                    actor,
                    showArtist,
                );
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Shuffle: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                await player.setShuffle(item.value, actor);
                break;
            }
            case UpdateItemType.StayFeature: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const member = await guild.members.fetch(socket.user.id);
                if (!(member instanceof GuildMember)) {
                    return callback({ status: Response.GenericError });
                }
                const failedChecks: Check[] = await getFailedChecks(
                    [Check.InVoice, Check.InSessionVoice],
                    guild.id,
                    member as GuildMember & { client: typeof client },
                );
                if (failedChecks.length > 0) {
                    return callback({ status: Response.UserNotInChannelError });
                }
                const response = await player.setStay(item.value, actor);
                switch (response) {
                    case PlayerResponse.FeatureDisabled:
                        return callback({
                            status: Response.FeatureDisabledError,
                        });
                    case PlayerResponse.FeatureNotWhitelisted:
                        return callback({
                            status: Response.FeatureNotWhitelistedError,
                        });
                    case PlayerResponse.QueueChannelMissing:
                        return callback({
                            status: Response.InactiveSessionError,
                        });
                }
                break;
            }
            case UpdateItemType.AutoLyricsFeature: {
                if (
                    !(
                        await guild?.members.fetch(socket.user.id)
                    )?.permissions.has(PermissionsBitField.Flags.ManageGuild)
                ) {
                    return callback({ status: Response.AuthenticationError });
                }
                if (item.value === true) {
                    if (!settings.features.autolyrics.enabled) {
                        return callback({
                            status: Response.FeatureDisabledError,
                        });
                    }
                    const whitelisted =
                        await guild.features.checkWhitelisted('autolyrics');
                    if (
                        whitelisted === WhitelistStatus.NotWhitelisted ||
                        whitelisted === WhitelistStatus.Expired
                    ) {
                        return callback({
                            status: Response.FeatureNotWhitelistedError,
                        });
                    }
                }
                await guild.settings.set('autolyrics', item.value);
                guild.sendWebUpdate('autoLyricsFeatureUpdate', {
                    enabled: item.value,
                });
                break;
            }
            case UpdateItemType.AutoPlayFeature: {
                if (
                    !(
                        await guild?.members.fetch(socket.user.id)
                    )?.permissions.has(PermissionsBitField.Flags.ManageGuild)
                ) {
                    return callback({ status: Response.AuthenticationError });
                }
                if (item.value === true) {
                    if (!settings.features.autoplay.enabled) {
                        return callback({
                            status: Response.FeatureDisabledError,
                        });
                    }
                    const whitelisted =
                        await guild.features.checkWhitelisted('autoplay');
                    if (
                        whitelisted === WhitelistStatus.NotWhitelisted ||
                        whitelisted === WhitelistStatus.Expired
                    ) {
                        return callback({
                            status: Response.FeatureNotWhitelistedError,
                        });
                    }
                }
                await guild.settings.set('autoplay', item.value);
                guild.sendWebUpdate('autoPlayFeatureUpdate', {
                    enabled: item.value,
                });
                break;
            }
            case UpdateItemType.SmartQueueFeature: {
                if (
                    !(
                        await guild?.members.fetch(socket.user.id)
                    )?.permissions.has(PermissionsBitField.Flags.ManageGuild)
                ) {
                    return callback({ status: Response.AuthenticationError });
                }
                if (item.value === true) {
                    if (!settings.features.smartqueue.enabled) {
                        return callback({
                            status: Response.FeatureDisabledError,
                        });
                    }
                    const whitelisted =
                        await guild.features.checkWhitelisted('smartqueue');
                    if (
                        whitelisted === WhitelistStatus.NotWhitelisted ||
                        whitelisted === WhitelistStatus.Expired
                    ) {
                        return callback({
                            status: Response.FeatureNotWhitelistedError,
                        });
                    }
                }
                await guild.settings.set('smartqueue', item.value);
                guild.sendWebUpdate('smartQueueFeatureUpdate', {
                    enabled: item.value,
                });
                break;
            }
            case UpdateItemType.SkipTo: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                if (
                    typeof item.value !== 'number' ||
                    !Number.isInteger(item.value) ||
                    item.value < 0 ||
                    item.value >= player.queue.tracks.length
                ) {
                    return callback({ status: Response.GenericError });
                }
                const member = (await guild.members.fetch(
                    socket.user.id,
                )) as GuildMember;
                const requesterStatus = await getRequesterStatus(
                    player.queue.current,
                    member,
                    player.queue.channel,
                );
                if (requesterStatus === RequesterStatus.NotRequester) {
                    return callback({ status: Response.AuthenticationError });
                }
                const showArtist =
                    (await guild.settings.get<boolean>('showartist')) ?? true;
                const response = await player.skipToQueuedTrack(
                    item.value + 1,
                    actor,
                    showArtist,
                );
                if (response === PlayerResponse.AdPlaying) {
                    return callback({ status: Response.AdPlayingError });
                }
                if (response === PlayerResponse.FeatureConflict) {
                    return callback({ status: Response.FeatureConflictError });
                }
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Move: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const from = item.value?.from;
                const to = item.value?.to;
                if (
                    typeof from !== 'number' ||
                    typeof to !== 'number' ||
                    !Number.isInteger(from) ||
                    !Number.isInteger(to) ||
                    from < 0 ||
                    to < 0 ||
                    from >= player.queue.tracks.length ||
                    to >= player.queue.tracks.length ||
                    from === to
                ) {
                    return callback({ status: Response.GenericError });
                }
                const track = player.queue.tracks[from];
                if (!track) {
                    return callback({ status: Response.GenericError });
                }
                const member = (await guild.members.fetch(
                    socket.user.id,
                )) as GuildMember;
                const requesterStatus = await getRequesterStatus(
                    track,
                    member,
                    player.queue.channel,
                );
                if (requesterStatus === RequesterStatus.NotRequester) {
                    return callback({ status: Response.AuthenticationError });
                }
                const showArtist =
                    (await guild.settings.get<boolean>('showartist')) ?? true;
                const response = await player.moveQueuedTrack(
                    from + 1,
                    to + 1,
                    actor,
                    showArtist,
                );
                if (response === PlayerResponse.FeatureConflict) {
                    return callback({ status: Response.FeatureConflictError });
                }
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Clear: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                if (player.queue.tracks.length === 0) {
                    return callback({ status: Response.GenericError });
                }
                const member = (await guild.members.fetch(
                    socket.user.id,
                )) as GuildMember;
                if (item.value === 'mine') {
                    const userTracks = player.queue.tracks.filter(
                        (track): boolean => track.requesterId === socket.user.id,
                    );
                    if (userTracks.length === 0) {
                        return callback({ status: Response.GenericError });
                    }
                    player.queue.tracks = player.queue.tracks.filter(
                        (track): boolean => track.requesterId !== socket.user.id,
                    );
                    player.logSessionEvent('QUEUE_CLEAR_MINE', actor);
                    if (player.memory.originalQueue) {
                        player.memory.originalQueue =
                            player.memory.originalQueue.filter(
                                (track): boolean =>
                                    track.requesterId !== socket.user.id,
                            );
                    }
                    guild.sendWebUpdate('queueUpdate', player.decorateQueue());
                    break;
                }
                const hasManageGuild = member?.permissions.has(
                    PermissionsBitField.Flags.ManageGuild,
                );
                const ownsAllTracks = player.queue.tracks.every(
                    (track): boolean => track.requesterId === socket.user.id,
                );
                if (!hasManageGuild && !ownsAllTracks) {
                    return callback({ status: Response.AuthenticationError });
                }
                const response = await player.clearQueue(actor);
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                break;
            }
            case UpdateItemType.Disconnect: {
                const player = await client.music.players.fetch(guild.id);
                if (!player) {
                    return callback({ status: Response.InactiveSessionError });
                }
                const member = (await guild.members.fetch(
                    socket.user.id,
                )) as GuildMember;
                const hasManageGuild = member?.permissions.has(
                    PermissionsBitField.Flags.ManageGuild,
                );
                const nonBotMembers =
                    member?.voice?.channel?.members?.filter(
                        (m): boolean => !m.user.bot,
                    ).size ?? 0;
                if (!hasManageGuild && nonBotMembers > 1) {
                    return callback({ status: Response.AuthenticationError });
                }
                const response = await player.disconnect(
                    member?.voice?.channelId ?? undefined,
                    actor,
                );
                if (response === PlayerResponse.FeatureConflict) {
                    return callback({ status: Response.FeatureConflictError });
                }
                if (response !== PlayerResponse.Success) {
                    return callback({ status: Response.GenericError });
                }
                if (
                    player.memory.isAdPlaying &&
                    player.memory.preAdPlaytimeMs !== undefined
                ) {
                    player.memory.adPlaytimeMs = player.memory.preAdPlaytimeMs;
                    await data.guild.set(
                        guild.id,
                        'ads.playtimeMs',
                        player.memory.preAdPlaytimeMs,
                    );
                }
                break;
            }
        }
        return callback({ status: Response.Success });
    },
};

export enum UpdateItemType {
    Add = 'add',
    Loop = 'loop',
    Volume = 'volume',
    Unmute = 'unmute',
    Paused = 'paused',
    Skip = 'skip',
    Previous = 'previous',
    Bassboost = 'bassboost',
    Nightcore = 'nightcore',
    Seek = 'seek',
    Remove = 'remove',
    Shuffle = 'shuffle',
    SkipTo = 'skipto',
    Move = 'move',
    Clear = 'clear',
    Disconnect = 'disconnect',
    AutoLyricsFeature = 'autoLyricsFeature',
    AutoPlayFeature = 'autoPlayFeature',
    SmartQueueFeature = 'smartQueueFeature',
    StayFeature = 'stayFeature',
}

export enum Response {
    Success = 'success',
    AuthenticationError = 'error-auth',
    GenericError = 'error-generic',
    ChannelMismatchError = 'error-channel-mismatch',
    InactiveSessionError = 'error-inactive-session',
    FeatureDisabledError = 'error-feature-disabled',
    FeatureNotWhitelistedError = 'error-feature-not-whitelisted',
    FeatureConflictError = 'error-feature-conflict',
    BotPermissionError = 'error-bot-permission',
    BotTimedOutError = 'error-bot-timed-out',
    NoResultsError = 'error-no-results',
    UserNotInChannelError = 'error-user-not-in-channel',
    NotReadyError = 'error-not-ready',
    AdPlayingError = 'error-ad-playing',
    NoPreviousTracksError = 'error-no-previous-tracks',
}
