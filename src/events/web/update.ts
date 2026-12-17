import type { QuaverClient } from '#src/lib';
import {
    type Initialized,
    QuaverGuild,
    WhitelistStatus,
} from '#src/lib/guild';
import { withGuildSmartQueueLock } from '#src/lib/multiInstance';
import { PlayerResponse, type QuaverNode, type QuaverPlayer } from '#src/lib/music';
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
    type Guild,
    GuildMember,
    PermissionsBitField,
    type Snowflake,
} from 'discord.js';
import type { Socket } from 'socket.io';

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
    NoFreeInstanceError = 'error-no-free-instance',
    UnknownOutcomeError = 'error-unknown-outcome',
}

type WebActorUser = { id: Snowflake; username: string };
type WrappedGuild = QuaverGuild<Initialized> & Guild;
type WebActor = { id: Snowflake; tag: string };

const GUILD_FEATURE_MAP = new Map<
    string,
    {
        key: 'autolyrics' | 'autoplay' | 'smartqueue';
        event: string;
    }
>([
    [
        UpdateItemType.AutoLyricsFeature,
        {
            key: 'autolyrics',
            event: 'autoLyricsFeatureUpdate',
        },
    ],
    [
        UpdateItemType.AutoPlayFeature,
        {
            key: 'autoplay',
            event: 'autoPlayFeatureUpdate',
        },
    ],
    [
        UpdateItemType.SmartQueueFeature,
        {
            key: 'smartqueue',
            event: 'smartQueueFeatureUpdate',
        },
    ],
]);

// Guild-wide ManageGuild settings handled on main (mirrors /autoplay and /settings)
const CHANNEL_CHECK_EXEMPT = new Set<string>([
    UpdateItemType.StayFeature,
    UpdateItemType.AutoLyricsFeature,
    UpdateItemType.AutoPlayFeature,
    UpdateItemType.SmartQueueFeature,
    UpdateItemType.Add,
]);

export interface WebAddExecutionOptions {
    expectedVoiceChannelId?: Snowflake;
    allocationId?: Snowflake;
    dispatchId?: Snowflake;
    deadlineAt?: number;
}

function isPastDeadline(deadlineAt?: number): boolean {
    return deadlineAt !== undefined && Date.now() >= deadlineAt;
}

async function resolveAddTracks(
    client: QuaverClient,
    guild: WrappedGuild,
    userId: Snowflake,
    query: string,
): Promise<{ status: Response; tracks?: QuaverSong[] }> {
    const result = await searchTracks(client, guild, query);
    switch (result.loadType) {
        case 'playlist':
            return {
                status: Response.Success,
                tracks: result.data.tracks.map((t: QuaverSong): QuaverSong => {
                    t.requesterId = userId;
                    t.id = crypto.randomUUID();
                    return t;
                }),
            };
        case 'track':
        case 'search': {
            const track: QuaverSong =
                result.loadType === 'search' ? result.data[0] : result.data;
            if (!track) return { status: Response.NoResultsError };
            track.requesterId = userId;
            track.id = crypto.randomUUID();
            return { status: Response.Success, tracks: [track] };
        }
        case 'empty':
            return { status: Response.NoResultsError };
        case 'error':
        default:
            return { status: Response.GenericError };
    }
}

async function verifyAddBeforeMutation(
    client: QuaverClient,
    guild: WrappedGuild,
    member: GuildMember,
    options?: WebAddExecutionOptions,
): Promise<Response> {
    if (isPastDeadline(options?.deadlineAt)) return Response.GenericError;
    if (
        client.multiInstanceWorker &&
        (options?.allocationId || options?.dispatchId)
    ) {
        const held = await client.multiInstanceWorker.confirmWebAllocation(
            guild.id,
            options.allocationId ?? '',
            { commit: true, dispatchId: options.dispatchId },
        );
        if (!held) return Response.GenericError;
    } else if (options?.allocationId && client.multiInstanceService) {
        const held = client.multiInstanceService.confirmLocalWebAllocation(
            guild.id,
            options.allocationId,
            true,
        );
        if (!held) return Response.GenericError;
    }
    if (isPastDeadline(options?.deadlineAt)) return Response.GenericError;
    if (
        options?.expectedVoiceChannelId &&
        member.voice.channelId !== options.expectedVoiceChannelId
    ) {
        return Response.ChannelMismatchError;
    }
    return Response.Success;
}

async function resolvePlayerForAdd(
    client: QuaverClient,
    guild: WrappedGuild,
    member: GuildMember,
    targetVoiceChannelId: Snowflake,
): Promise<
    | { status: Response.Success; player: QuaverPlayer<QuaverNode> }
    | { status: Response }
> {
    const existingPlayer = client.music.players.cache.get(guild.id);
    if (existingPlayer?.voice.connected) {
        if (
            existingPlayer.voice.channelId &&
            existingPlayer.voice.channelId !== targetVoiceChannelId
        ) {
            return { status: Response.ChannelMismatchError };
        }
        return { status: Response.Success, player: existingPlayer };
    }
    const targetChannel = (guild.channels.cache.get(targetVoiceChannelId) ??
        member.voice.channel) as QuaverChannels;
    const player = await guild.getPlayer({
        textChannel: targetChannel,
        voiceChannelId: targetVoiceChannelId,
    });
    if (!player) return { status: Response.GenericError };
    return { status: Response.Success, player };
}

async function handleAddUpdate(
    client: QuaverClient,
    guild: WrappedGuild,
    user: WebActorUser,
    query: string,
    options?: WebAddExecutionOptions,
): Promise<Response> {
    if (isPastDeadline(options?.deadlineAt)) return Response.GenericError;
    const member = (await guild.members.fetch(user.id)) as GuildMember;
    if (
        options?.expectedVoiceChannelId &&
        member.voice.channelId !== options.expectedVoiceChannelId
    ) {
        return Response.ChannelMismatchError;
    }
    const compatible = await guild.checkPlayerCompatibility({
        member,
        runChecks: true,
        webResponse: true,
    });
    if (compatible !== Response.Success) return compatible;

    const resolvedTracks = await resolveAddTracks(client, guild, user.id, query);
    if (resolvedTracks.status !== Response.Success || !resolvedTracks.tracks) {
        return resolvedTracks.status;
    }
    // Prepare async settings before requesting final lease commit so no stale
    // async gap exists between commit confirmation and starting addTracksToQueue.
    const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
    const precheck = await verifyAddBeforeMutation(
        client,
        guild,
        member,
        options,
    );
    if (precheck !== Response.Success) return precheck;

    const targetVoiceChannelId =
        options?.expectedVoiceChannelId ?? member.voice.channelId;
    const playerResolution = await resolvePlayerForAdd(
        client,
        guild,
        member,
        targetVoiceChannelId,
    );
    if (
        playerResolution.status !== Response.Success ||
        !('player' in playerResolution)
    ) {
        return playerResolution.status;
    }

    const addResult = await playerResolution.player.addTracksToQueue(
        resolvedTracks.tracks,
        user.id,
        false,
        showArtist,
    );
    if (addResult === PlayerResponse.RestartInProgress) {
        return Response.GenericError;
    }
    guild.sendWebUpdate('queueUpdate', playerResolution.player.decorateQueue());
    return Response.Success;
}

async function handleSkipUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const requesterStatus = await getRequesterStatus(
        player.queue.current,
        (await guild.members.fetch(user.id)) as GuildMember,
        player.queue.channel,
    );
    if (requesterStatus !== RequesterStatus.NotRequester) {
        const showArtist =
            (await guild.settings.get<boolean>('showartist')) ?? true;
        if (isPastDeadline(deadlineAt)) return Response.GenericError;
        const response = await player.skipCurrentTrack(actor, showArtist);
        return response === PlayerResponse.Success
            ? Response.Success
            : Response.GenericError;
    }
    const skip = player.memory.skip ?? {
        required: Math.ceil(
            (await guild.members.fetchMe()).voice.channel.members.filter(
                (m): boolean => !m.user.bot,
            ).size / 2,
        ),
        users: [],
    };
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    if (skip.users.includes(user.id)) return Response.GenericError;
    const wouldMeetQuorum = skip.users.length + 1 >= skip.required;
    if (wouldMeetQuorum) {
        const showArtist =
            (await guild.settings.get<boolean>('showartist')) ?? true;
        if (isPastDeadline(deadlineAt)) return Response.GenericError;
        skip.users.push(user.id);
        player.memory.skip = skip;
        const response = await player.skipCurrentTrack(actor, showArtist);
        return response === PlayerResponse.Success
            ? Response.Success
            : Response.GenericError;
    }
    skip.users.push(user.id);
    player.memory.skip = skip;
    return Response.Success;
}

async function handlePreviousUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const requesterStatus = await getRequesterStatus(
        player.queue.current,
        (await guild.members.fetch(user.id)) as GuildMember,
        player.queue.channel,
    );
    if (requesterStatus === RequesterStatus.NotRequester) {
        return Response.AuthenticationError;
    }
    const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    const response = await player.playPreviousTrack(actor, showArtist);
    if (response === PlayerResponse.AdPlaying) return Response.AdPlayingError;
    if (response === PlayerResponse.NoPreviousTracks) {
        return Response.NoPreviousTracksError;
    }
    return response === PlayerResponse.Success
        ? Response.Success
        : Response.GenericError;
}

async function handleSeekUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    position: number,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const requesterStatus = await getRequesterStatus(
        player.queue.current,
        (await guild.members.fetch(user.id)) as GuildMember,
        player.queue.channel,
    );
    if (requesterStatus === RequesterStatus.NotRequester) {
        return Response.AuthenticationError;
    }
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    const response = await player.seekTo(position, actor);
    if (response === PlayerResponse.AdPlaying) return Response.AdPlayingError;
    return response === PlayerResponse.Success
        ? Response.Success
        : Response.GenericError;
}

async function handleRemoveUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    index: number,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const track = player.queue.tracks[index];
    if (!track) return Response.GenericError;
    const authorizedTrackId = track.id;
    const requesterStatus = await getRequesterStatus(
        track,
        (await guild.members.fetch(user.id)) as GuildMember,
        player.queue.channel,
    );
    if (requesterStatus === RequesterStatus.NotRequester) {
        return Response.AuthenticationError;
    }
    const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    const response = await player.removeQueuedTrack(
        index + 1,
        actor,
        showArtist,
        authorizedTrackId,
        guild,
    );
    return response === PlayerResponse.Success
        ? Response.Success
        : Response.GenericError;
}

async function handleStayFeatureUpdate(
    client: QuaverClient,
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    enabled: boolean,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const member = await guild.members.fetch(user.id);
    if (!(member instanceof GuildMember)) return Response.GenericError;
    const failedChecks: Check[] = await getFailedChecks(
        [Check.InVoice, Check.InSessionVoice],
        guild.id,
        member as GuildMember & { client: typeof client },
    );
    if (failedChecks.length > 0) return Response.UserNotInChannelError;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    const response = await player.setStay(enabled, actor);
    if (response === PlayerResponse.FeatureDisabled) {
        return Response.FeatureDisabledError;
    }
    if (response === PlayerResponse.FeatureNotWhitelisted) {
        return Response.FeatureNotWhitelistedError;
    }
    if (response === PlayerResponse.QueueChannelMissing) {
        return Response.InactiveSessionError;
    }
    return Response.Success;
}

async function handleGuildFeatureUpdate(
    client: QuaverClient,
    guild: WrappedGuild,
    user: WebActorUser,
    featureType: string,
    enabled: boolean,
): Promise<Response> {
    const config = GUILD_FEATURE_MAP.get(featureType);
    if (!config) return Response.GenericError;
    const member = await guild.members.fetch(user.id);
    if (!member?.permissions.has(PermissionsBitField.Flags.ManageGuild)) {
        return Response.AuthenticationError;
    }
    if (enabled === true) {
        if (!settings.features[config.key].enabled) {
            return Response.FeatureDisabledError;
        }
        const whitelisted = await guild.features.checkWhitelisted(config.key);
        if (
            whitelisted === WhitelistStatus.NotWhitelisted ||
            whitelisted === WhitelistStatus.Expired
        ) {
            return Response.FeatureNotWhitelistedError;
        }
    }
    if (config.key === 'smartqueue') {
        return withGuildSmartQueueLock(guild.id, async (): Promise<Response> => {
            await guild.settings.set(config.key, enabled);
            const player = await client.music?.players.fetch(guild.id);
            if (player) {
                const altRes = await player.setAlternate(enabled);
                if (altRes !== PlayerResponse.Success) {
                    guild.sendWebUpdate(config.event, { enabled });
                }
            } else {
                guild.sendWebUpdate(config.event, { enabled });
            }
            client.multiInstanceService?.broadcastSmartQueueUpdate(
                guild.id,
                enabled,
            );
            return Response.Success;
        });
    }
    await guild.settings.set(config.key, enabled);
    guild.sendWebUpdate(config.event, { enabled });
    return Response.Success;
}

async function handleSkipToUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    index: unknown,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= player.queue.tracks.length
    ) {
        return Response.GenericError;
    }
    const targetTrack = player.queue.tracks[index];
    const currentTrack = player.queue.current;
    if (!targetTrack || !currentTrack) return Response.GenericError;
    const member = (await guild.members.fetch(user.id)) as GuildMember;
    const requesterStatus = await getRequesterStatus(
        currentTrack,
        member,
        player.queue.channel,
    );
    if (requesterStatus === RequesterStatus.NotRequester) {
        return Response.AuthenticationError;
    }
    const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    const response = await player.skipToQueuedTrack(
        index + 1,
        actor,
        showArtist,
        {
            expectedCurrentTrackId: currentTrack.id,
            expectedCurrentTrack: currentTrack,
            expectedTargetTrackId: targetTrack.id,
            expectedTargetTrack: targetTrack,
            prewrappedGuild: guild,
        },
    );
    if (response === PlayerResponse.AdPlaying) return Response.AdPlayingError;
    if (response === PlayerResponse.FeatureConflict) {
        return Response.FeatureConflictError;
    }
    if (response === PlayerResponse.InsufficientPermissions) {
        return Response.AuthenticationError;
    }
    return response === PlayerResponse.Success
        ? Response.Success
        : Response.GenericError;
}

async function handleMoveUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    value: any,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const from = value?.from;
    const to = value?.to;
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
        return Response.GenericError;
    }
    const track = player.queue.tracks[from];
    if (!track) return Response.GenericError;
    const member = (await guild.members.fetch(user.id)) as GuildMember;
    const requesterStatus = await getRequesterStatus(
        track,
        member,
        player.queue.channel,
    );
    if (requesterStatus === RequesterStatus.NotRequester) {
        return Response.AuthenticationError;
    }
    const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    const response = await player.moveQueuedTrack(
        from + 1,
        to + 1,
        actor,
        showArtist,
        {
            expectedTrackId: track.id,
            expectedTrack: track,
            prewrappedGuild: guild,
        },
    );
    if (response === PlayerResponse.FeatureConflict) {
        return Response.FeatureConflictError;
    }
    return response === PlayerResponse.Success
        ? Response.Success
        : Response.GenericError;
}

async function handleClearUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    value: unknown,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    if (player.queue.tracks.length === 0) return Response.GenericError;
    const member = (await guild.members.fetch(user.id)) as GuildMember;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    if (value === 'mine') {
        const userTracks = player.queue.tracks.filter(
            (track): boolean => track.requesterId === user.id,
        );
        if (userTracks.length === 0) return Response.GenericError;
        const removedIds = new Set(
            userTracks
                .map((track): string => track.id)
                .filter((id): boolean => Boolean(id)),
        );
        player.queue.tracks = player.queue.tracks.filter(
            (track): boolean => track.requesterId !== user.id,
        );
        player.logSessionEvent('QUEUE_CLEAR_MINE', actor);
        if (player.memory.originalQueue) {
            player.memory.originalQueue = player.memory.originalQueue.filter(
                (track): boolean => track.requesterId !== user.id,
            );
        }
        if (player.memory.shuffledQueue && removedIds.size > 0) {
            player.memory.shuffledQueue = player.memory.shuffledQueue.filter(
                (id): boolean => !removedIds.has(id),
            );
        }
        guild.sendWebUpdate('queueUpdate', player.decorateQueue());
        return Response.Success;
    }
    const hasManageGuild = member?.permissions.has(
        PermissionsBitField.Flags.ManageGuild,
    );
    const response = await player.clearQueue(actor, {
        prewrappedGuild: guild,
        requiredRequesterId: hasManageGuild ? undefined : user.id,
    });
    if (response === PlayerResponse.InsufficientPermissions) {
        return Response.AuthenticationError;
    }
    return response === PlayerResponse.Success
        ? Response.Success
        : Response.GenericError;
}

async function handleDisconnectUpdate(
    guild: WrappedGuild,
    player: QuaverPlayer<QuaverNode>,
    user: WebActorUser,
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const member = (await guild.members.fetch(user.id)) as GuildMember;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;
    const hasManageGuild = member?.permissions.has(
        PermissionsBitField.Flags.ManageGuild,
    );
    const response = await player.disconnect(
        member?.voice?.channelId ?? undefined,
        actor,
        {
            prewrappedGuild: guild,
            requireAloneUserId: hasManageGuild ? undefined : user.id,
            restoreAdPlaytime: true,
        },
    );
    if (response === PlayerResponse.FeatureConflict) {
        return Response.FeatureConflictError;
    }
    if (response === PlayerResponse.InsufficientPermissions) {
        return Response.AuthenticationError;
    }
    return response === PlayerResponse.Success
        ? Response.Success
        : Response.GenericError;
}

async function handlePlayerControlUpdate(
    client: QuaverClient,
    guild: WrappedGuild,
    user: WebActorUser,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    item: { type: string; value?: any },
    actor: WebActor,
    deadlineAt?: number,
): Promise<Response> {
    const player = await client.music.players.fetch(guild.id);
    if (!player) return Response.InactiveSessionError;
    if (isPastDeadline(deadlineAt)) return Response.GenericError;

    switch (item.type) {
        case UpdateItemType.Loop:
            await player.setLoopMode(item.value, actor);
            return Response.Success;
        case UpdateItemType.Volume:
            return (await player.setVolumeTo(item.value, actor)) ===
                PlayerResponse.Success
                ? Response.Success
                : Response.GenericError;
        case UpdateItemType.Unmute:
            return (await player.unmute(actor)) === PlayerResponse.Success
                ? Response.Success
                : Response.GenericError;
        case UpdateItemType.Paused: {
            const res = await player.setPause(item.value, actor);
            if (res === PlayerResponse.AdPlaying) return Response.AdPlayingError;
            return res === PlayerResponse.Success
                ? Response.Success
                : Response.GenericError;
        }
        case UpdateItemType.Skip:
            return handleSkipUpdate(guild, player, user, actor, deadlineAt);
        case UpdateItemType.Previous:
            return handlePreviousUpdate(guild, player, user, actor, deadlineAt);
        case UpdateItemType.Bassboost:
            await player.setBassboost(item.value, false, actor);
            return Response.Success;
        case UpdateItemType.Nightcore:
            await player.setNightcore(item.value, false, actor);
            return Response.Success;
        case UpdateItemType.Seek:
            return handleSeekUpdate(
                guild,
                player,
                user,
                item.value,
                actor,
                deadlineAt,
            );
        case UpdateItemType.Remove:
            return handleRemoveUpdate(
                guild,
                player,
                user,
                item.value,
                actor,
                deadlineAt,
            );
        case UpdateItemType.Shuffle:
            await player.setShuffle(item.value, actor);
            return Response.Success;
        case UpdateItemType.SkipTo:
            return handleSkipToUpdate(
                guild,
                player,
                user,
                item.value,
                actor,
                deadlineAt,
            );
        case UpdateItemType.Move:
            return handleMoveUpdate(
                guild,
                player,
                user,
                item.value,
                actor,
                deadlineAt,
            );
        case UpdateItemType.Clear:
            return handleClearUpdate(
                guild,
                player,
                user,
                item.value,
                actor,
                deadlineAt,
            );
        case UpdateItemType.Disconnect:
            return handleDisconnectUpdate(
                guild,
                player,
                user,
                actor,
                deadlineAt,
            );
        case UpdateItemType.StayFeature:
            return handleStayFeatureUpdate(
                client,
                guild,
                player,
                user,
                item.value,
                actor,
                deadlineAt,
            );
        default:
            return Response.GenericError;
    }
}

export async function executeWebUpdateForClient(
    client: QuaverClient,
    guildId: Snowflake,
    user: WebActorUser,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    item: { type: string; value?: any },
    addOptions?: WebAddExecutionOptions,
): Promise<{ status: Response }> {
    if (isPastDeadline(addOptions?.deadlineAt)) {
        return { status: Response.GenericError };
    }
    const rawGuild = client.guilds.cache.get(guildId);
    if (!rawGuild) return { status: Response.GenericError };
    const guild = await QuaverGuild.wrap(rawGuild);
    if (
        !CHANNEL_CHECK_EXEMPT.has(item.type) &&
        (await guild.members.fetch(user.id))?.voice.channelId !==
            guild.members.me?.voice.channelId
    ) {
        return { status: Response.ChannelMismatchError };
    }
    if (isPastDeadline(addOptions?.deadlineAt)) {
        return { status: Response.GenericError };
    }
    const actor: WebActor = { id: user.id, tag: user.username };
    if (item.type === UpdateItemType.Add) {
        return {
            status: await handleAddUpdate(
                client,
                guild,
                user,
                item.value,
                addOptions,
            ),
        };
    }
    if (GUILD_FEATURE_MAP.has(item.type)) {
        return {
            status: await handleGuildFeatureUpdate(
                client,
                guild,
                user,
                item.type,
                item.value,
            ),
        };
    }
    return {
        status: await handlePlayerControlUpdate(
            client,
            guild,
            user,
            item,
            actor,
            addOptions?.deadlineAt,
        ),
    };
}

async function routeMultiInstanceAdd(
    client: QuaverClient,
    guildId: Snowflake,
    user: WebActorUser,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    item: { type: UpdateItemType; value?: any },
    preferredInstanceId?: string,
): Promise<{ status: string; instanceId?: string }> {
    const mi = client.multiInstanceService;
    const rawGuild = client.guilds.cache.get(guildId);
    if (!mi || !rawGuild) return { status: Response.GenericError };
    const member = await rawGuild.members.fetch(user.id).catch((): null => null);
    if (!member?.voice.channelId) {
        return { status: Response.UserNotInChannelError };
    }
    const allocatedVoiceChannelId = member.voice.channelId;
    const resolved = await mi.resolveWebAddInstance(
        rawGuild,
        allocatedVoiceChannelId,
        preferredInstanceId,
    );
    if (!resolved) {
        return { status: Response.NoFreeInstanceError };
    }
    const mainId = mi.getMainInstanceId();
    try {
        if (resolved.instanceId === mainId) {
            const res = await executeWebUpdateForClient(
                client,
                guildId,
                user,
                item,
                {
                    expectedVoiceChannelId: allocatedVoiceChannelId,
                    allocationId: resolved.allocationId || undefined,
                },
            );
            return { status: res.status, instanceId: mainId };
        }
        const res = await mi.dispatchWebUpdate(resolved.instanceId, {
            guildId,
            user,
            item,
            expectedVoiceChannelId: allocatedVoiceChannelId,
            allocationId: resolved.allocationId || undefined,
        });
        return { status: res.status, instanceId: resolved.instanceId };
    } finally {
        mi.releaseWebAllocation(
            resolved.instanceId,
            guildId,
            resolved.allocationId,
        );
    }
}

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
        instanceId?: string,
    ): Promise<void> {
        const { client } = await import('#src/main');
        if (!socket.guilds?.find((guild): boolean => guild.id === guildId)) {
            return callback({ status: Response.AuthenticationError });
        }
        const user: WebActorUser = {
            id: socket.user.id,
            username: socket.user.username,
        };
        if (GUILD_FEATURE_MAP.has(item.type)) {
            const res = await executeWebUpdateForClient(
                client,
                guildId,
                user,
                item,
            );
            return callback(res);
        }
        const mi = client.multiInstanceService;
        if (item.type === UpdateItemType.Add && mi) {
            const res = await routeMultiInstanceAdd(
                client,
                guildId,
                user,
                item,
                instanceId,
            );
            return callback(res);
        }
        const mainId = mi?.getMainInstanceId() ?? 'main';
        if (instanceId && instanceId !== mainId && mi) {
            const res = await mi.dispatchWebUpdate(instanceId, {
                guildId,
                user,
                item,
            });
            return callback(res);
        }
        const res = await executeWebUpdateForClient(client, guildId, user, item);
        return callback(res);
    },
};
