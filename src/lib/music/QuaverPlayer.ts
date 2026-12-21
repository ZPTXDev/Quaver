import type { QuaverClient } from '#src/lib/QuaverClient';
import {
    type MessageOptionsBuilderInputs,
    type MessageOptionsBuilderOptions,
    MessageOptionsBuilderType,
} from '#src/lib/ReplyHandler';
import { data } from '#src/lib/data';
import { type Initialized, QuaverGuild, WhitelistStatus } from '#src/lib/guild';
import { logger } from '#src/lib/logger';
import { withGuildStayLock } from '#src/lib/multiInstance/smartQueueLock';
import { updateHandler } from '#src/lib/state';
import { buildMessageOptions, getTrackMarkdownLocaleString, type QuaverChannels, type QuaverSong, settings, } from '#src/lib/util';
import { LoopType, QuaverQueue } from './QuaverQueue';
import { msToTime, msToTimeString } from '@zptxdev/zptx-lib';
import {
    ChannelType,
    type Guild,
    type Message,
    type MessageCreateOptions,
    MessageFlags,
    PermissionsBitField,
    type Snowflake,
} from 'discord.js';
import { type LavalinkNode, LavalinkPlayer, type PlayerEffect } from './lavalink';
import { PlayerResponse } from './types';

export interface QuaverPlayerJSON {
    version: 1;
    guildId: Snowflake;
    voiceChannelId: Snowflake | null;
    textChannelId: Snowflake | null;
    volume: number;
    playing: boolean;
    paused: boolean;
    position: number;
    loop: LoopType;
    queue: {
        current: QuaverSong | null;
        tracks: QuaverSong[];
    };
    effects: {
        bassboost: boolean;
        nightcore: boolean;
    };
    memory: {
        // Queue transforms
        shuffle: boolean;
        alternate: boolean;
        originalQueue?: QuaverSong[];
        shuffledQueue?: string[];
        // Skip voting
        skip?: {
            required: number;
            users: Snowflake[];
        };
        // Track failure handling
        failureCount?: number;
        // Advertisement state
        adPlaytimeMs?: number;
        preAdPlaytimeMs?: number;
        isAdPlaying?: boolean;
        savedFilters?: {
            bassboost: boolean;
            nightcore: boolean;
        };
        // Timing and session tracking
        trackStartTime?: number;
        pausedTimestamp?: number;
        lastResumeTime?: number;
        lastPauseDuration?: number;
        // UI state
        currentNowPlayingMessageId?: Snowflake;
        // Autoplay state
        autoplayQueue?: QuaverSong[];
        autoplayHistory?: QuaverSong[];
        isAutoplayActive?: boolean;
        lastPlayedTrack?: QuaverSong;
        autoplayFailureCount?: number;
        // Volume memory (for mute/unmute)
        previousVolume?: number;
        // Track history (for /previous command)
        trackHistory?: QuaverSong[];
    };
    sessionLogs: {
        timestamp: number;
        action: string;
        userId: string | null;
        userTag: string | null;
        details: string | null;
    }[];
}

export const MAX_TRACK_RECOVERY_ATTEMPTS = 2;

export const QUAVER_EFFECTS: Record<'bassboost' | 'nightcore', PlayerEffect> = {
    bassboost: {
        id: 'bassboost',
        filters: {
            equalizer: [
                {
                    band: 0,
                    gain: 0.2,
                },
                {
                    band: 1,
                    gain: 0.15,
                },
                {
                    band: 2,
                    gain: 0.1,
                },
                {
                    band: 3,
                    gain: 0.05,
                },
                {
                    band: 4,
                    gain: 0.0,
                },
                ...Array.from({ length: 10 }).map(
                    (_, i): { band: number; gain: number } => ({
                        band: i + 5,
                        gain: -0.05,
                    }),
                ),
            ],
        },
    },
    nightcore: {
        id: 'nightcore',
        filters: {
            timescale: {
                speed: 1.125,
                pitch: 1.125,
                rate: 1,
            },
        },
    },
};

export class QuaverPlayer<
    TNode extends LavalinkNode = LavalinkNode,
> extends LavalinkPlayer<TNode> {
    client: QuaverClient;
    guild: Guild;
    timeout: {
        standard?: ReturnType<typeof setTimeout>;
        pause?: ReturnType<typeof setTimeout>;
        end?: number;
        pausedAlone?: boolean;
    } = {};
    voiceState: {
        serverMute?: boolean;
        serverDeaf?: boolean;
    } = {};
    restoredFromResumedSession?: boolean;
    // overriding native queue type
    queue!: QuaverQueue;
    memory: {
        // Effects
        bassboost: boolean;
        nightcore: boolean;
        // Queue transforms
        shuffle: boolean;
        alternate: boolean;
        originalQueue?: QuaverSong[];
        shuffledQueue?: string[];
        // Skip voting
        skip?: {
            required: number;
            users: Snowflake[];
        };
        // Track failure handling
        failureCount?: number;
        userStopped?: boolean;
        recoveringTrack?: {
            token: symbol;
            attempt: number;
            id?: string;
            encoded: string;
        };
        recoveryAttempts?: {
            attempt: number;
            id?: string;
            encoded: string;
            count: number;
        };
        // Advertisement state
        adPlaytimeMs: number;
        preAdPlaytimeMs?: number;
        isAdPlaying: boolean;
        savedFilters?: {
            bassboost: boolean;
            nightcore: boolean;
        };
        // Timing and session tracking
        trackStartTime?: number;
        pausedTimestamp?: number;
        lastResumeTime?: number;
        lastPauseDuration?: number;
        // UI state
        currentNowPlayingMessageId?: Snowflake;
        // Autoplay state
        autoplayQueue?: QuaverSong[];
        autoplayHistory?: QuaverSong[];
        isAutoplayActive?: boolean;
        lastPlayedTrack?: QuaverSong;
        autoplayFailureCount?: number;
        // Volume memory (for mute/unmute)
        previousVolume?: number;
        // Track history (for /previous command)
        trackHistory?: QuaverSong[];
    } = {
        bassboost: false,
        nightcore: false,
        shuffle: false,
        alternate: false,
        adPlaytimeMs: 0,
        isAdPlaying: false,
    };
    sessionLogs: {
        timestamp: number;
        action: string;
        userId: string | null;
        userTag: string | null;
        details: string | null;
    }[] = [];

    constructor(node: TNode, guild: Guild) {
        super(node, guild.id);
        this.client = guild.client as QuaverClient;
        this.guild = guild;
        this.queue = new QuaverQueue(this);
        this.queue.channel = null;
    }

    /**
     * Sends a message to the bound text channel.
     * @param inputData - The data to be used. Can be a string, ContainerBuilder, or an array of either.
     * @param options - Extra data, such as type or components, or files.
     * @returns The message that was sent.
     */
    async sendMessage(
        inputData: MessageOptionsBuilderInputs,
        {
            type = MessageOptionsBuilderType.Neutral,
            components = null,
            files = null,
        }: MessageOptionsBuilderOptions = {},
    ): Promise<Message | undefined> {
        const sendMsgOpts = buildMessageOptions(inputData, {
            type,
            components,
            files,
        }) as MessageCreateOptions;
        sendMsgOpts.flags = [MessageFlags.IsComponentsV2];
        sendMsgOpts.allowedMentions = { parse: [] };

        // Apply silent messages flag
        const guild = await QuaverGuild.wrap(this.guild);
        const silentMessages =
            (await guild.settings.get<boolean>('silentmessages')) ?? true;
        if (silentMessages) {
            sendMsgOpts.flags = [
                MessageFlags.IsComponentsV2,
                MessageFlags.SuppressNotifications,
            ];
        }

        const channel = this.queue.channel;
        if (
            !channel
                ?.permissionsFor(this.client.user.id)
                ?.has(
                    new PermissionsBitField([
                        PermissionsBitField.Flags.ViewChannel,
                        PermissionsBitField.Flags.SendMessages,
                    ]),
                )
        ) {
            return undefined;
        }
        if (this.guild.members.me.isCommunicationDisabled()) {
            return undefined;
        }
        try {
            return await channel.send(sendMsgOpts);
        } catch (error) {
            if (error instanceof Error) {
                logger.error(`${error.message}\n${error.stack}`);
            }
            return undefined;
        }
    }

    logSessionEvent(
        action: string,
        actor?: { id: string; tag: string } | string | null,
        details: string | null = null,
    ): void {
        let userId: string | null = null;
        let userTag: string | null = null;
        if (actor) {
            if (typeof actor === 'string') {
                userId = actor;
                const user = this.client.users.cache.get(actor);
                userTag = user?.tag ?? null;
            } else {
                userId = actor.id;
                userTag = actor.tag;
            }
        }
        this.sessionLogs.push({
            timestamp: Date.now(),
            action,
            userId,
            userTag,
            details,
        });
        if (this.sessionLogs.length > 100) {
            this.sessionLogs.shift();
        }
        QuaverGuild.wrap(this.guild)
            .then((wrappedGuild): void => {
                wrappedGuild.sendWebUpdate(
                    'sessionLogUpdate',
                    this.sessionLogs,
                );
            })
            .catch((err): void => {
                logger.error(`Error sending web update: ${err.message}`);
            });
    }

    get restartReady(): boolean {
        return (
            updateHandler.restartInProgress && (this.paused || !this.playing)
        );
    }

    /**
     * Add a track to the queue.
     * @param tracks - The track(s) to add.
     * @param requesterId - The ID of the user who requested the track(s).
     * @param next - Whether to insert the track in the next position.
     * @param showArtist - Whether to include the artist name in the session log.
     * @returns The position of the track in the queue. (e.g. 1 - 10, 34, etc.)
     */
    async addTracksToQueue(
        tracks: QuaverSong | QuaverSong[],
        requesterId: Snowflake,
        next = false,
        showArtist = false,
    ): Promise<PlayerResponse | string> {
        if (updateHandler.restartInProgress) {
            return PlayerResponse.RestartInProgress;
        }
        const added = Array.isArray(tracks) ? tracks : [tracks];
        const wasEmptyBeforeAdd =
            (!this.queue.current || (!this.playing && !this.paused)) &&
            this.queue.tracks.length === 0;

        // Clear autoplay state when user adds tracks
        if (this.memory.isAutoplayActive) {
            this.memory.isAutoplayActive = false;
            this.memory.autoplayQueue = [];
            this.memory.autoplayFailureCount = 0;
            this.logSessionEvent('AUTOPLAY_STOP', null, 'User added tracks');
        }

        this.queue.add(added, { requester: { id: requesterId }, next });
        if (added.length === 1) {
            this.logSessionEvent(
                'QUEUE_ADD',
                requesterId,
                getTrackMarkdownLocaleString(added[0], showArtist),
            );
        } else {
            this.logSessionEvent(
                'QUEUE_ADD',
                requesterId,
                `${added.length} tracks`,
            );
        }
        const transformsActive = this.memory.shuffle || this.memory.alternate;
        if (transformsActive) {
            if (!this.memory.originalQueue) {
                this.memory.originalQueue = [...this.queue.tracks];
            } else if (next && this.queue.current) {
                const base = this.memory.originalQueue;
                base.splice(0, 0, ...added);
            } else {
                this.memory.originalQueue.push(...added);
            }
            this.recomputeQueue();
        }
        const positions: number[] = [];
        const ids = new Set(added.map((t): string => t.id));
        if (wasEmptyBeforeAdd) {
            positions.push(0);
            for (let i = 1; i < added.length; i++) {
                positions.push(i);
            }
        } else {
            for (let i = 0; i < this.queue.tracks.length; i++) {
                if (ids.has(this.queue.tracks[i].id)) {
                    positions.push(i + 1);
                }
            }
        }
        let result: string;
        if (positions.length === 0) {
            result = '?';
        } else if (positions.length === 1) {
            result = positions[0].toString();
        } else if (
            positions.every(
                (v, i): boolean => i === 0 || v === positions[i - 1] + 1,
            )
        ) {
            result = `${positions[0]} - ${positions[positions.length - 1]}`;
        } else {
            const firstFive = positions.slice(0, 5).join(', ');
            result = positions.length > 5 ? `${firstFive}, ...` : firstFive;
        }
        if (!this.playing && !this.paused) {
            await this.queue.start();
        }
        return result;
    }

    /**
     * Toggle 24/7 mode.
     * @param enabled - Whether the feature is enabled.
     * @param actor - The user who triggered the change.
     * @returns Whether the feature was enabled.
     */
    async setStay(
        enabled: boolean,
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);
        if (!settings.features.stay.enabled) {
            return PlayerResponse.FeatureDisabled;
        }
        if (settings.features.stay.whitelist) {
            const whitelisted = await guild.features.checkWhitelisted('stay');
            if (
                whitelisted === WhitelistStatus.NotWhitelisted ||
                whitelisted === WhitelistStatus.Expired
            ) {
                return PlayerResponse.FeatureNotWhitelisted;
            }
        }
        if (!this.queue.channel?.id) {
            return PlayerResponse.QueueChannelMissing;
        }
        return withGuildStayLock(
            this.guild.id,
            async (): Promise<PlayerResponse> => {
                this.logSessionEvent(
                    'STAY',
                    actor,
                    enabled ? 'ENABLED' : 'DISABLED',
                );
                await guild.settings.set('stay.enabled', enabled);
                const stayChannelId = enabled ? this.voice.channelId : null;
                if (enabled) {
                    await guild.settings.set(
                        'stay.channel',
                        this.voice.channelId,
                    );
                    await guild.settings.set(
                        'stay.text',
                        this.queue.channel.id,
                    );
                }
                this.reconcileStayTimeout(guild, enabled, stayChannelId);
                guild.sendWebUpdate('stayFeatureUpdate', { enabled });
                this.client.multiInstanceService?.broadcastStayUpdate(
                    guild.id,
                    enabled,
                    stayChannelId,
                );
                return PlayerResponse.Success;
            },
        );
    }

    /**
     * Reconcile this player's inactivity timer with the guild-wide Stay setting.
     * Clears the standard inactivity timeout if this session owns Stay, or starts
     * one if the player is idle and no longer protected by Stay.
     */
    reconcileStayTimeout(
        guild: QuaverGuild<Initialized> & Guild,
        stayEnabled: boolean,
        stayChannelId: string | null,
    ): void {
        const ownsStay =
            stayEnabled &&
            Boolean(stayChannelId) &&
            this.voice.channelId === stayChannelId;
        if (ownsStay) {
            if (this.timeout.standard) {
                clearTimeout(this.timeout.standard);
                delete this.timeout.standard;
                guild.sendWebUpdate('timeoutUpdate', false);
            }
            return;
        }
        if (
            (!this.queue.current || (!this.playing && !this.paused)) &&
            !this.timeout.pause
        ) {
            if (this.timeout.standard) clearTimeout(this.timeout.standard);
            this.timeout.standard = setTimeout(
                (p, g): void => {
                    logger.info(`[G ${g.id}] Disconnecting (inactivity)`);
                    p.sendMessage(
                        g.locale('MUSIC.DISCONNECT.INACTIVITY.DISCONNECTED'),
                        {
                            type: MessageOptionsBuilderType.Warning,
                        },
                    );
                    p.disconnect();
                },
                30 * 60 * 1000,
                this,
                guild,
            );
            this.timeout.end = Date.now() + 30 * 60 * 1000;
            guild.sendWebUpdate('timeoutUpdate', this.timeout.end);
        }
    }

    /**
     * Toggle bass boost mode.
     * @param enabled - Whether the feature is enabled.
     * @param suppressWebUpdate - If true, skip sending web update (useful for batching multiple filter changes).
     * @param actor - The user who triggered the change.
     * @returns Whether the feature was enabled.
     */
    async setBassboost(enabled: boolean, suppressWebUpdate = false, actor?: { id: string; tag: string } | string | null): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);
        this.logSessionEvent(
            'BASSBOOST',
            actor,
            enabled ? 'ENABLED' : 'DISABLED',
        );
        await this.effects.set(QUAVER_EFFECTS.bassboost, enabled);
        this.memory.bassboost = this.effects.has('bassboost');
        if (!suppressWebUpdate) {
            guild.sendWebUpdate('filterUpdate', {
                bassboost: this.memory.bassboost,
                nightcore: this.memory.nightcore,
            });
        }
        return PlayerResponse.Success;
    }

    /**
     * Bind the player to a text channel.
     * @param channel - The channel to bind to.
     * @param actor - The user who triggered the change.
     * @returns Whether the player was bound.
     */
    async bindTextChannel(
        channel: QuaverChannels,
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        if (
            !channel
                .permissionsFor(this.client.user.id)
                .has(
                    new PermissionsBitField([
                        PermissionsBitField.Flags.ViewChannel,
                        PermissionsBitField.Flags.SendMessages,
                    ]),
                )
        ) {
            return PlayerResponse.InsufficientPermissions;
        }
        const guild = await QuaverGuild.wrap(this.guild);
        this.queue.channel = channel;
        this.logSessionEvent('BIND', actor, channel.id);
        guild.sendWebUpdate('textChannelUpdate', channel.name);
        if (await guild.settings.get('stay.enabled')) {
            await guild.settings.set('stay.text', channel.id);
        }
        return PlayerResponse.Success;
    }

    private isUserAloneInVoiceChannel(
        guild: QuaverGuild<Initialized> & Guild,
        userId: Snowflake,
        fallbackChannelId?: Snowflake,
    ): boolean {
        const activeChannelId = this.voice.channelId ?? fallbackChannelId;
        const channel =
            (activeChannelId
                ? guild.channels?.cache?.get(activeChannelId)
                : undefined) ?? guild.members?.cache?.get(userId)?.voice?.channel;
        if (!channel || !('members' in channel) || !channel.members) {
            return false;
        }
        if (!channel.members.has(userId)) {
            return false;
        }
        return (
            channel.members.filter((m): boolean => !m.user.bot).size <= 1
        );
    }

    private async persistPreAdPlaytime(guildId: Snowflake): Promise<boolean> {
        if (
            !this.memory.isAdPlaying ||
            this.memory.preAdPlaytimeMs === undefined
        ) {
            return true;
        }
        const preAdPlaytimeMs = this.memory.preAdPlaytimeMs;
        const persisted = await data.guild.set(
            guildId,
            'ads.playtimeMs',
            preAdPlaytimeMs,
        );
        if (!persisted) return false;
        this.memory.adPlaytimeMs = preAdPlaytimeMs;
        return true;
    }

    private findQueuedTrackIndex(
        position: number,
        expectedTrackId?: string,
        expectedTrack?: QuaverSong,
    ): number {
        if (expectedTrackId !== undefined) {
            return this.queue.tracks.findIndex(
                (t): boolean => t.id === expectedTrackId,
            );
        }
        if (expectedTrack !== undefined) {
            return this.queue.tracks.findIndex(
                (t): boolean => t === expectedTrack,
            );
        }
        const index = position - 1;
        return index >= 0 && index < this.queue.tracks.length ? index : -1;
    }

    /**
     * Clear the queue.
     * @param actor - The user who triggered the change.
     * @param options - Optional prewrapped guild and required sole requester ID checked right before clearing.
     * @returns Whether the queue was cleared.
     */
    async clearQueue(
        actor?: { id: string; tag: string } | string | null,
        options?: {
            prewrappedGuild?: QuaverGuild<Initialized> & Guild;
            requiredRequesterId?: Snowflake;
        },
    ): Promise<PlayerResponse> {
        if (this.queue.tracks.length === 0) {
            return PlayerResponse.QueueInsufficientTracks;
        }
        const guild =
            options?.prewrappedGuild ?? (await QuaverGuild.wrap(this.guild));
        // Revalidate synchronously after any await with no intervening await before clear()
        if (this.queue.tracks.length === 0) {
            return PlayerResponse.QueueInsufficientTracks;
        }
        if (
            options?.requiredRequesterId &&
            !this.queue.tracks.every(
                (track): boolean =>
                    track.requesterId === options.requiredRequesterId,
            )
        ) {
            return PlayerResponse.InsufficientPermissions;
        }
        this.logSessionEvent('QUEUE_CLEAR', actor);
        this.queue.clear();
        delete this.memory.originalQueue;
        delete this.memory.shuffledQueue;
        guild.sendWebUpdate('queueUpdate', []);
        return PlayerResponse.Success;
    }

    /**
     * Disconnects and cleans up the player.
     * @param channelId - The channel to disconnect from.
     * @param actor - The user who triggered the change.
     * @param options - Optional prewrapped guild, occupancy guard, and pre-teardown ad playtime restoration.
     * @returns Whether the player was disconnected.
     */
    async disconnect(
        channelId?: Snowflake,
        actor?: { id: string; tag: string } | string | null,
        options?: {
            prewrappedGuild?: QuaverGuild<Initialized> & Guild;
            requireAloneUserId?: Snowflake;
            restoreAdPlaytime?: boolean;
        },
    ): Promise<PlayerResponse> {
        const guild =
            options?.prewrappedGuild ?? (await QuaverGuild.wrap(this.guild));
        if (
            (await guild.settings.get('stay.enabled')) &&
            (await guild.features.isFeatureActive('stay'))
        ) {
            const stayChannelId =
                await guild.settings.get<Snowflake>('stay.channel');
            const currentChannelId = this.voice.channelId ?? channelId;
            if (
                !stayChannelId ||
                !currentChannelId ||
                currentChannelId === stayChannelId
            ) {
                return PlayerResponse.FeatureConflict;
            }
        }
        const requireAloneUserId = options?.requireAloneUserId;
        if (
            requireAloneUserId &&
            !this.isUserAloneInVoiceChannel(guild, requireAloneUserId, channelId)
        ) {
            return PlayerResponse.InsufficientPermissions;
        }
        if (
            options?.restoreAdPlaytime &&
            !(await this.persistPreAdPlaytime(guild.id))
        ) {
            return PlayerResponse.InputInvalid;
        }
        // Re-check occupancy synchronously with no intervening await before teardown
        if (
            requireAloneUserId &&
            !this.isUserAloneInVoiceChannel(guild, requireAloneUserId, channelId)
        ) {
            return PlayerResponse.InsufficientPermissions;
        }
        this.logSessionEvent('DISCONNECT', actor);
        clearTimeout(this.timeout.standard);
        clearTimeout(this.timeout.pause);
        this.timeout.pausedAlone = false;
        this.voice.disconnect();
        this.client.connectionHealth.updateMediaEndpoint(null);
        await this.client.music.players.destroy(guild.id);
        guild.sendWebUpdate('playerDisconnect');
        const voiceChannel = this.client.guilds.cache
            .get(guild.id)
            ?.channels.cache.get(channelId ?? this.voice.channelId);
        if (voiceChannel?.type !== ChannelType.GuildStageVoice) {
            return PlayerResponse.Success;
        }
        const permissions = this.client.guilds.cache
            .get(guild.id)
            ?.channels.cache.get(channelId ?? this.voice.channelId)
            .permissionsFor(this.client.user.id);
        if (
            !permissions?.has(
                new PermissionsBitField([
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.Connect,
                    PermissionsBitField.Flags.Speak,
                ]),
            )
        ) {
            return PlayerResponse.Success;
        }
        if (!permissions?.has(PermissionsBitField.StageModerator)) {
            return PlayerResponse.Success;
        }
        const me = await this.client.guilds.cache
            .get(guild.id)
            ?.members.fetchMe();
        if (me.isCommunicationDisabled()) return PlayerResponse.Success;
        if (
            voiceChannel.stageInstance?.topic !==
            guild.locale('MISC.STAGE_TOPIC')
        ) {
            return PlayerResponse.Success;
        }
        try {
            await voiceChannel.stageInstance.delete();
        } catch (error) {
            if (error instanceof Error) {
                logger.error(`${error.message}\n${error.stack}`);
            }
        }
        return PlayerResponse.Success;
    }

    /**
     * Change the looping mode.
     * @param type - The type of looping to use.
     * @param actor - The user who triggered the change.
     * @returns Whether the looping mode was changed.
     */
    async setLoopMode(
        type: LoopType,
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);
        this.queue.setLoop(type);
        let loopStr = 'DISABLED';
        if (type === LoopType.Song) {
            loopStr = 'TRACK';
        } else if (type === LoopType.Queue) {
            loopStr = 'QUEUE';
        }
        this.logSessionEvent('LOOP', actor, loopStr);
        guild.sendWebUpdate('loopUpdate', type);
        return PlayerResponse.Success;
    }

    /**
     * Move a track in the queue.
     * @param oldPosition - The old position of the track.
     * @param newPosition - The new position of the track.
     * @param actor - The user who triggered the change.
     * @param showArtist - Whether to include the artist name in the session log.
     * @param options - Optional authorized track identity and prewrapped guild to verify at mutation time.
     * @returns Whether the track was moved.
     */
    async moveQueuedTrack(
        oldPosition: number,
        newPosition: number,
        actor?: { id: string; tag: string } | string | null,
        showArtist = false,
        options?: {
            expectedTrackId?: string;
            expectedTrack?: QuaverSong;
            prewrappedGuild?: QuaverGuild<Initialized> & Guild;
            suppressWebUpdate?: boolean;
        },
    ): Promise<PlayerResponse> {
        const guild =
            options?.prewrappedGuild ?? (await QuaverGuild.wrap(this.guild));
        // Validate synchronously right before mutating (no intervening await)
        if (this.queue.tracks.length <= 1) {
            return PlayerResponse.QueueInsufficientTracks;
        }
        if (this.memory.shuffle || this.memory.alternate) {
            return PlayerResponse.FeatureConflict;
        }
        const fromIndex = this.findQueuedTrackIndex(
            oldPosition,
            options?.expectedTrackId,
            options?.expectedTrack,
        );
        const toIndex = newPosition - 1;
        if (
            fromIndex === -1 ||
            toIndex < 0 ||
            toIndex >= this.queue.tracks.length ||
            fromIndex === toIndex
        ) {
            return PlayerResponse.InputOutOfRange;
        }
        const moved = this.queue.tracks.splice(fromIndex, 1)[0];
        this.queue.tracks.splice(toIndex, 0, moved);
        this.logSessionEvent(
            'QUEUE_MOVE',
            actor,
            moved
                ? `${getTrackMarkdownLocaleString(moved, showArtist)} \`${fromIndex + 1} -> ${newPosition}\``
                : `\`${fromIndex + 1} -> ${newPosition}\``,
        );
        if (!options?.suppressWebUpdate) {
            guild.sendWebUpdate('queueUpdate', this.decorateQueue());
        }
        return PlayerResponse.Success;
    }

    /**
     * Toggle nightcore mode.
     * @param enabled - Whether the feature is enabled.
     * @param suppressWebUpdate - If true, skip sending web update (useful for batching multiple filter changes).
     * @param actor - The user who triggered the change.
     * @returns Whether the feature was enabled.
     */
    async setNightcore(enabled: boolean, suppressWebUpdate = false, actor?: { id: string; tag: string } | string | null): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);
        this.logSessionEvent(
            'NIGHTCORE',
            actor,
            enabled ? 'ENABLED' : 'DISABLED',
        );
        await this.effects.set(QUAVER_EFFECTS.nightcore, enabled);
        this.memory.nightcore = this.effects.has('nightcore');
        if (!suppressWebUpdate) {
            guild.sendWebUpdate('filterUpdate', {
                bassboost: this.memory.bassboost,
                nightcore: this.memory.nightcore,
            });
        }
        return PlayerResponse.Success;
    }

    /**
     * Pause the player.
     * @param paused - Whether to pause the player.
     * @param actor - The user who triggered the change.
     * @returns Whether the player was paused.
     */
    async setPause(
        paused: boolean,
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        // we only prevent pausing / resuming when we triggered the pause
        // after pausing, we'll set restartReady to true, indicating end of a track
        // (only for restartStrategy: track)
        if (this.restartReady) return PlayerResponse.RestartInProgress;
        if (this.memory.isAdPlaying) return PlayerResponse.AdPlaying;
        const guild = await QuaverGuild.wrap(this.guild);
        if (this.paused === paused) {
            return PlayerResponse.PlayerStateUnchanged;
        }
        if (paused) {
            await this.pause();
            // Track when we paused for long pause detection
            this.memory.pausedTimestamp = Date.now();
        } else {
            // Calculate pause duration before resuming
            const pauseDuration = this.memory.pausedTimestamp
                ? Date.now() - this.memory.pausedTimestamp
                : 0;

            // When resuming after a long pause, ensure we have a track to play
            const hasCurrentTrack = this.queue.current && (this.playing || this.paused);
            await this.resume();
            this.timeout.pausedAlone = false;

            // Track resume time and pause duration for trackEnd to detect premature ends
            this.memory.lastResumeTime = Date.now();
            this.memory.lastPauseDuration = pauseDuration;
            delete this.memory.pausedTimestamp;

            // After resume, check if we need to start playback
            // If there was a current track but player isn't playing, start the queue
            if (hasCurrentTrack && !this.playing && this.queue.tracks.length > 0) {
                await this.queue.start();
            } else if (!hasCurrentTrack && this.queue.tracks.length > 0) {
                // No current track, but we have queued tracks - start the queue
                await this.queue.start();
            }
        }
        this.logSessionEvent(paused ? 'PAUSE' : 'RESUME', actor);
        guild.sendWebUpdate('pauseUpdate', this.paused);
        return PlayerResponse.Success;
    }

    /**
     * Remove a track from the queue.
     * @param position - The position of the track.
     * @param actor - The user who triggered the change.
     * @param showArtist - Whether to include the artist name in the session log.
     * @param expectedTrackId - Optional authorized track ID to verify at mutation time.
     * @param prewrappedGuild - Optional already-wrapped guild to avoid an extra async lookup before mutation.
     * @returns Whether the track was removed.
     */
    async removeQueuedTrack(
        position: number,
        actor?: { id: string; tag: string } | string | null,
        showArtist = false,
        expectedTrackId?: string,
        prewrappedGuild?: QuaverGuild<Initialized> & Guild,
    ): Promise<PlayerResponse> {
        if (this.queue.tracks.length === 0)
            return PlayerResponse.QueueInsufficientTracks;
        if (!expectedTrackId && (position < 1 || position > this.queue.tracks.length))
            return PlayerResponse.InputOutOfRange;
        const guild = prewrappedGuild ?? (await QuaverGuild.wrap(this.guild));
        const transformsActive = this.memory.shuffle || this.memory.alternate;
        const visible = this.queue.tracks;
        let targetIndex: number;
        if (expectedTrackId !== undefined) {
            targetIndex = visible.findIndex(
                (s): boolean => s.id === expectedTrackId,
            );
            if (targetIndex === -1) return PlayerResponse.InputOutOfRange;
        } else {
            if (visible.length === 0)
                return PlayerResponse.QueueInsufficientTracks;
            if (position < 1 || position > visible.length)
                return PlayerResponse.InputOutOfRange;
            targetIndex = position - 1;
        }
        const removedSong = visible[targetIndex];
        this.logSessionEvent(
            'QUEUE_REMOVE',
            actor,
            removedSong
                ? getTrackMarkdownLocaleString(removedSong, showArtist)
                : null,
        );
        this.queue.remove(targetIndex);
        if (transformsActive && this.memory.originalQueue) {
            // Remove from canonical order
            const base = this.memory.originalQueue;
            const baseIdx = base.findIndex(
                (s): boolean => s.id === removedSong.id,
            );
            if (baseIdx !== -1) base.splice(baseIdx, 1);
            // Remove from shuffledQueue if present
            if (this.memory.shuffledQueue) {
                const idx = this.memory.shuffledQueue.indexOf(removedSong.id);
                if (idx !== -1) this.memory.shuffledQueue.splice(idx, 1);
            }
            // Recompute final visible queue
            this.recomputeQueue();
        }
        guild.sendWebUpdate('queueUpdate', this.decorateQueue());
        return PlayerResponse.Success;
    }

    /**
     * Seek to a position in the current track.
     * @param position - The position of the track to seek to.
     * @param actor - The user who triggered the change.
     * @returns Whether the seeking was successful.
     */
    async seekTo(
        position: number,
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        if (this.restartReady) return PlayerResponse.RestartInProgress;
        if (this.memory.isAdPlaying) return PlayerResponse.AdPlaying;
        if (!this.queue.current || (!this.playing && !this.paused)) {
            return PlayerResponse.PlayerIdle;
        }
        if (this.queue.current.info.isStream) {
            return PlayerResponse.PlayerIsStream;
        }
        if (position < 0 || position > this.queue.current.info.length) {
            return PlayerResponse.InputOutOfRange;
        }
        await this.seek(position);
        const duration = msToTime(position);
        const durationString = msToTimeString(duration, true);
        this.logSessionEvent('SEEK', actor, durationString);
        return PlayerResponse.Success;
    }

    private shuffleQueue(base: QuaverSong[]): QuaverSong[] {
        if (base.length === 0) return [];
        const ids = base.map((s): string => s.id);
        // If we already have a shuffledQueue, reuse it and only
        // sync changes (added/removed tracks) instead of reshuffling.
        if (!this.memory.shuffledQueue) {
            // Initial shuffle: Fisher–Yates on ids
            const arr = [...ids];
            for (let i = arr.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [arr[i], arr[j]] = [arr[j], arr[i]];
            }
            this.memory.shuffledQueue = arr;
        } else {
            // Sync existing shuffledQueue with current base
            const inBase = new Set(ids);
            // 1. Drop ids that no longer exist
            const shuffled = this.memory.shuffledQueue.filter((id): boolean =>
                inBase.has(id),
            );
            // 2. Add new ids (those not in shuffled yet) at random positions
            const inShuffled = new Set(shuffled);
            const missing = ids.filter((id): boolean => !inShuffled.has(id));
            for (const id of missing) {
                const pos = Math.floor(Math.random() * (shuffled.length + 1));
                shuffled.splice(pos, 0, id);
            }
            this.memory.shuffledQueue = shuffled;
        }
        const byId = new Map<string, QuaverSong>(
            base.map((song): [string, QuaverSong] => [song.id, song]),
        );
        return this.memory.shuffledQueue
            .map((id): QuaverSong | undefined => byId.get(id))
            .filter((s): s is QuaverSong => !!s);
    }

    private alternateQueue(base: QuaverSong[]): QuaverSong[] {
        if (base.length === 0) return [];
        const groups = new Map<Snowflake, QuaverSong[]>();
        for (const song of base) {
            if (!groups.has(song.requesterId)) groups.set(song.requesterId, []);
            groups.get(song.requesterId)!.push(song);
        }
        const result: QuaverSong[] = [];
        while ([...groups.values()].some((g): boolean => g.length > 0)) {
            for (const songs of groups.values()) {
                if (songs.length > 0) {
                    result.push(songs.shift()!);
                }
            }
        }
        return result;
    }

    recomputeQueue(): void {
        const transformsActive = this.memory.shuffle || this.memory.alternate;
        if (!transformsActive) {
            delete this.memory.originalQueue;
            delete this.memory.shuffledQueue;
            return;
        }
        const current = this.queue.current || null;
        const currentId = current?.id;
        // baseSource EXCLUDES current track
        // Use originalQueue if it exists AND is non-empty, otherwise use current queue.tracks
        const baseSource =
            (this.memory.originalQueue && this.memory.originalQueue.length > 0
                ? this.memory.originalQueue
                : this.queue.tracks.filter(
                    (t: QuaverSong): boolean => t.id !== currentId,
                )) ||
            [];
        let transformed = [...baseSource];
        if (this.memory.shuffle) {
            transformed = this.shuffleQueue(transformed);
        } else {
            delete this.memory.shuffledQueue;
        }
        if (this.memory.alternate) {
            // INCLUDE current for fairness
            const withCurrent = current
                ? [current, ...transformed]
                : transformed;
            const alternated = this.alternateQueue(withCurrent);
            // REMOVE current again after alternation
            transformed = alternated.filter((t): boolean => t.id !== currentId);
        }
        this.queue.tracks = transformed;
    }

    /**
     * Toggle shuffle.
     * @param enabled - Whether to enable shuffle.
     * @param actor - The user who triggered the change.
     * @returns Whether shuffle was enabled.
     */
    async setShuffle(
        enabled: boolean,
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);
        const wasActive = this.memory.shuffle || this.memory.alternate;
        this.memory.shuffle = enabled;
        this.logSessionEvent(
            'SHUFFLE',
            actor,
            enabled ? 'ENABLED' : 'DISABLED',
        );
        const isActive = this.memory.shuffle || this.memory.alternate;
        if (!wasActive && isActive) {
            // First time any transform is turned on → snapshot.
            this.memory.originalQueue = [...this.queue.tracks];
        }
        if (wasActive && !isActive) {
            // All transforms are now off → restore and clear state.
            if (this.memory.originalQueue) {
                this.queue.tracks = [...this.memory.originalQueue];
            }
            delete this.memory.originalQueue;
            delete this.memory.shuffledQueue;
        } else {
            this.recomputeQueue();
        }
        guild.sendWebUpdate('shuffleUpdate', enabled);
        guild.sendWebUpdate('queueUpdate', this.decorateQueue());
        return PlayerResponse.Success;
    }

    /**
     * Toggle alternating (smart queue).
     * @param enabled - Whether to enable alternating.
     * @param actor - The user who triggered the change.
     * @param suppressWebUpdate - If true, skip emitting smartQueueFeatureUpdate (still emits queueUpdate).
     * @returns Whether alternating was enabled.
     */
    async setAlternate(
        enabled: boolean,
        actor?: { id: string; tag: string } | string | null,
        suppressWebUpdate = false,
    ): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);
        if (!settings.features.smartqueue.enabled) {
            return PlayerResponse.FeatureDisabled;
        }
        if (enabled && settings.features.smartqueue.whitelist) {
            const whitelisted =
                await guild.features.checkWhitelisted('smartqueue');
            if (
                whitelisted === WhitelistStatus.NotWhitelisted ||
                whitelisted === WhitelistStatus.Expired
            ) {
                return PlayerResponse.FeatureNotWhitelisted;
            }
        }
        const wasActive = this.memory.shuffle || this.memory.alternate;
        this.memory.alternate = enabled;
        this.logSessionEvent(
            'SMARTQUEUE',
            actor,
            enabled ? 'ENABLED' : 'DISABLED',
        );
        const isActive = this.memory.shuffle || this.memory.alternate;
        if (!wasActive && isActive) {
            // First time any transform is turned on → snapshot.
            this.memory.originalQueue = [...this.queue.tracks];
        }
        if (wasActive && !isActive) {
            // All transforms off → restore and clear.
            if (this.memory.originalQueue) {
                this.queue.tracks = [...this.memory.originalQueue];
            }
            delete this.memory.originalQueue;
            delete this.memory.shuffledQueue;
        } else {
            this.recomputeQueue();
        }
        if (!suppressWebUpdate) {
            guild.sendWebUpdate('smartQueueFeatureUpdate', { enabled });
        }
        guild.sendWebUpdate('queueUpdate', this.decorateQueue());
        return PlayerResponse.Success;
    }

    /**
     * Skip the current track.
     * @param actor - The user who triggered the change.
     * @param showArtist - Whether to include the artist name in the session log.
     * @returns Whether the track was skipped.
     */
    async skipCurrentTrack(
        actor?: { id: string; tag: string } | string | null,
        showArtist = false,
    ): Promise<PlayerResponse> {
        if (this.restartReady) return PlayerResponse.RestartInProgress;
        if (this.memory.isAdPlaying) return PlayerResponse.AdPlaying;
        if (!this.queue.current || (!this.playing && !this.paused)) {
            return PlayerResponse.PlayerIdle;
        }

        // Add current track to history (skip ads, but include autoplay tracks)
        if (this.queue.current && !this.isAdTrack(this.queue.current)) {
            if (!this.memory.trackHistory) {
                this.memory.trackHistory = [];
            }
            // Mark if this was an autoplayed track (requested by the bot, not by a user)
            const trackToAdd = { ...this.queue.current };
            if (this.queue.current.requesterId === this.client.user.id) {
                trackToAdd.wasAutoplay = true;
            }
            this.memory.trackHistory.push(trackToAdd);
            // Keep only last 100 tracks
            if (this.memory.trackHistory.length > 100) {
                this.memory.trackHistory.shift();
            }
        }

        // If autoplay is active and queue will be empty after skip, add next autoplay track
        if (
            this.memory.isAutoplayActive &&
            this.queue.tracks.length === 0 &&
            this.memory.autoplayQueue?.length > 0
        ) {
            const nextAutoplayTrack = this.memory.autoplayQueue.shift();
            if (nextAutoplayTrack) {
                this.queue.add(nextAutoplayTrack);

                // Add current track to history for deduplication
                if (!this.memory.autoplayHistory) {
                    this.memory.autoplayHistory = [];
                }
                if (this.queue.current) {
                    this.memory.autoplayHistory.push(this.queue.current);
                }
            }
        }

        // Skip current track and start next
        // Note: player.stop() emits trackEnd with reason='stopped', but mayStartNext['stopped'] = false
        // so the trackEnd event is NOT emitted to the handler. We must manually advance the queue.
        // Pass force=true to bypass loop logic (e.g., song loop)
        this.logSessionEvent(
            'SKIP',
            actor,
            this.queue.current
                ? getTrackMarkdownLocaleString(this.queue.current, showArtist)
                : null,
        );
        await this.queue.skip();
        await this.queue.start(true);
        return PlayerResponse.Success;
    }

    private matchesCurrentTrack(
        expectedCurrentTrackId?: string,
        expectedCurrentTrack?: QuaverSong | null,
    ): boolean {
        if (expectedCurrentTrackId !== undefined) {
            return this.queue.current?.id === expectedCurrentTrackId;
        }
        if (expectedCurrentTrack !== undefined) {
            return this.queue.current === expectedCurrentTrack;
        }
        return true;
    }

    private rollbackSkipToReorder(
        targetTrack: QuaverSong,
        originalIndex: number,
    ): void {
        if (this.queue.tracks[0] !== targetTrack) return;
        this.queue.tracks.splice(0, 1);
        this.queue.tracks.splice(
            Math.min(originalIndex, this.queue.tracks.length),
            0,
            targetTrack,
        );
    }

    /**
     * Skip to a specific position in the queue.
     * @param position - The position to skip to.
     * @param actor - The user who triggered the change.
     * @param showArtist - Whether to include the artist name in the session log.
     * @param options - Optional expected current/target track identity and prewrapped guild.
     * @returns Whether the player was skipped to the position.
     */
    async skipToQueuedTrack(
        position: number,
        actor?: { id: string; tag: string } | string | null,
        showArtist = false,
        options?: {
            expectedCurrentTrackId?: string;
            expectedCurrentTrack?: QuaverSong | null;
            expectedTargetTrackId?: string;
            expectedTargetTrack?: QuaverSong;
            prewrappedGuild?: QuaverGuild<Initialized> & Guild;
        },
    ): Promise<PlayerResponse> {
        const guild =
            options?.prewrappedGuild ?? (await QuaverGuild.wrap(this.guild));
        // Validate all preconditions synchronously with no intervening await before mutating
        if (this.restartReady) return PlayerResponse.RestartInProgress;
        if (this.memory.isAdPlaying) return PlayerResponse.AdPlaying;
        if (!this.queue.current || (!this.playing && !this.paused)) {
            return PlayerResponse.PlayerIdle;
        }
        if (
            !this.matchesCurrentTrack(
                options?.expectedCurrentTrackId,
                options?.expectedCurrentTrack,
            )
        ) {
            return PlayerResponse.InsufficientPermissions;
        }
        const targetIndex = this.findQueuedTrackIndex(
            position,
            options?.expectedTargetTrackId,
            options?.expectedTargetTrack,
        );
        if (targetIndex === -1) return PlayerResponse.InputOutOfRange;
        const targetTrack = this.queue.tracks[targetIndex];
        let reordered = false;
        if (this.queue.tracks.length > 1 && targetIndex > 0) {
            if (this.memory.shuffle || this.memory.alternate) {
                return PlayerResponse.FeatureConflict;
            }
            const [moved] = this.queue.tracks.splice(targetIndex, 1);
            this.queue.tracks.unshift(moved);
            reordered = true;
        }
        this.logSessionEvent(
            'SKIPTO',
            actor,
            targetTrack
                ? getTrackMarkdownLocaleString(targetTrack, showArtist)
                : null,
        );
        try {
            const skipResponse = await this.skipCurrentTrack(actor, showArtist);
            if (skipResponse !== PlayerResponse.Success) {
                if (reordered) {
                    this.rollbackSkipToReorder(targetTrack, targetIndex);
                }
                return skipResponse;
            }
            if (reordered) {
                guild.sendWebUpdate('queueUpdate', this.decorateQueue());
            }
            return PlayerResponse.Success;
        } catch (error) {
            if (reordered) {
                this.rollbackSkipToReorder(targetTrack, targetIndex);
            }
            throw error;
        }
    }

    /**
     * Go back to the previous track.
     * @param actor - The user who triggered the change.
     * @param showArtist - Whether to include the artist name in the session log.
     * @returns Whether the previous track was played.
     */
    async playPreviousTrack(
        actor?: { id: string; tag: string } | string | null,
        showArtist = false,
    ): Promise<PlayerResponse> {
        if (this.restartReady) return PlayerResponse.RestartInProgress;
        if (this.memory.isAdPlaying) return PlayerResponse.AdPlaying;

        // Check if there are any previous tracks
        if (!this.memory.trackHistory || this.memory.trackHistory.length === 0) {
            return PlayerResponse.NoPreviousTracks;
        }

        // Get the previous track
        const previousTrack = this.memory.trackHistory.pop()!;

        // If there's a current track, push it to the front of the queue
        if (this.queue.current) {
            this.queue.tracks.unshift(this.queue.current);
        }

        // Set the previous track as current and play it
        this.queue.current = previousTrack;
        this.logSessionEvent(
            'PREVIOUS',
            actor,
            getTrackMarkdownLocaleString(previousTrack, showArtist),
        );
        await this.play(previousTrack);

        return PlayerResponse.Success;
    }

    /**
     * Stop (and reset) the player.
     * @returns Whether the player was stopped.
     */
    async reset(
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        if (this.memory.isAdPlaying) return PlayerResponse.AdPlaying;
        if (!this.queue.current || (!this.playing && !this.paused)) {
            return PlayerResponse.PlayerIdle;
        }
        const guild = await QuaverGuild.wrap(this.guild);
        this.logSessionEvent('STOP', actor);
        this.queue.clear();
        this.queue.previous = [];
        delete this.memory.originalQueue;
        delete this.memory.shuffledQueue;
        // Mark that user explicitly stopped - prevents autoplay from triggering
        this.memory.userStopped = true;
        // Skip current track - trackEnd handler will see the queue is empty
        await this.queue.skip();
        // Manually advance queue to nullify current and emit finish event
        // Force=true bypasses loop logic to prevent re-queuing during stop
        await this.queue.next(true);
        guild.sendWebUpdate('queueUpdate', []);
        return PlayerResponse.Success;
    }

    /**
     * Set the volume of the player.
     * @param volume - The volume to set the player to.
     * @param actor - The user who triggered the change.
     * @returns Whether the volume was set.
     */
    async setVolumeTo(
        volume: number,
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);
        if (volume < 0 || volume > 200) {
            return PlayerResponse.InputOutOfRange;
        }

        // Capture current volume before muting (setting to 0)
        if (volume === 0 && this.volume > 0) {
            this.memory.previousVolume = this.volume;
        }

        // Clear volume memory if setting to non-zero while at 0
        if (this.volume === 0 && volume !== 0 && this.memory.previousVolume !== undefined) {
            delete this.memory.previousVolume;
        }

        await this.setVolume(volume);
        this.logSessionEvent('VOLUME', actor, volume.toString());
        guild.sendWebUpdate('volumeUpdate', volume);
        return PlayerResponse.Success;
    }

    /**
     * Unmute the player by restoring the previous volume.
     * @param actor - The user who triggered the change.
     * @returns Whether the unmute was successful.
     */
    async unmute(
        actor?: { id: string; tag: string } | string | null,
    ): Promise<PlayerResponse> {
        const guild = await QuaverGuild.wrap(this.guild);

        // Only unmute if currently at 0 volume
        if (this.volume !== 0) {
            return PlayerResponse.PlayerStateUnchanged;
        }

        // Restore previous volume or default to 100
        const targetVolume = this.memory.previousVolume ?? 100;

        await this.setVolume(targetVolume);
        delete this.memory.previousVolume;

        this.logSessionEvent('UNMUTE', actor, targetVolume.toString());
        guild.sendWebUpdate('volumeUpdate', targetVolume);
        return PlayerResponse.Success;
    }

    /**
     * Decorate the queue with requester info.
     * @returns The decorated queue.
     */
    decorateQueue(): QuaverSong[] {
        // Filter out autoplay tracks from the queue display
        const visibleTracks = this.memory.isAutoplayActive
            ? this.queue.tracks.filter((t): boolean =>
                !this.memory.autoplayQueue?.some((apt): boolean => apt.id === t.id)
              )
            : this.queue.tracks;

        return visibleTracks.map((t): QuaverSong => {
            const user = this.client.users.cache.get(t.requesterId);
            return {
                ...t,
                requesterTag: user?.tag,
                requesterAvatar: user?.avatar,
            };
        });
    }

    /**
     * Check if a track is an advertisement.
     * @param track - The track to check.
     * @returns Whether the track is an ad.
     */
    isAdTrack(track: QuaverSong): boolean {
        return track.isAd === true;
    }

    isAutoplayTrack(): boolean {
        return this.memory.isAutoplayActive === true;
    }

    toJSON(): QuaverPlayerJSON {
        return {
            version: 1,
            guildId: this.guild.id,
            voiceChannelId: this.voice.channelId ?? null,
            textChannelId: this.queue.channel?.id ?? null,
            volume: this.volume,
            playing: this.playing,
            paused: this.paused,
            position: this.position ?? 0,
            loop: this.queue.loop.type,
            queue: {
                current: this.queue.current && !this.isAdTrack(this.queue.current)
                    ? this.queue.current
                    : null,
                tracks: this.queue.tracks.filter((track): boolean => !this.isAdTrack(track)),
            },
            effects: {
                bassboost: this.memory.bassboost,
                nightcore: this.memory.nightcore,
            },
            memory: {
                shuffle: this.memory.shuffle,
                alternate: this.memory.alternate,
                originalQueue: this.memory.originalQueue
                    ? [...this.memory.originalQueue]
                    : undefined,
                shuffledQueue: this.memory.shuffledQueue
                    ? [...this.memory.shuffledQueue]
                    : undefined,
                failureCount: this.memory.failureCount,
                skip: this.memory.skip
                    ? {
                          required: this.memory.skip.required,
                          users: [...this.memory.skip.users],
                      }
                    : undefined,
                adPlaytimeMs: this.memory.adPlaytimeMs,
                preAdPlaytimeMs: this.memory.preAdPlaytimeMs,
                isAdPlaying: this.memory.isAdPlaying,
                savedFilters: this.memory.savedFilters
                    ? {
                          bassboost: this.memory.savedFilters.bassboost,
                          nightcore: this.memory.savedFilters.nightcore,
                      }
                    : undefined,
                trackStartTime: this.memory.trackStartTime,
                currentNowPlayingMessageId: this.memory.currentNowPlayingMessageId,
                autoplayQueue: this.memory.autoplayQueue
                    ? [...this.memory.autoplayQueue]
                    : undefined,
                autoplayHistory: this.memory.autoplayHistory
                    ? [...this.memory.autoplayHistory]
                    : undefined,
                isAutoplayActive: this.memory.isAutoplayActive,
                previousVolume: this.memory.previousVolume,
                trackHistory: this.memory.trackHistory
                    ? [...this.memory.trackHistory]
                    : undefined,
            },
            sessionLogs: [...this.sessionLogs],
        };
    }
}
