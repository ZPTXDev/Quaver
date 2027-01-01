import { MessageOptionsBuilderType } from '#src/lib';
import { data } from '#src/lib/data';
import { QuaverGuild, WhitelistStatus } from '#src/lib/guild';
import { logger } from '#src/lib/logger';
import {
    LoopType,
    MAX_TRACK_RECOVERY_ATTEMPTS,
    mayStartNext,
    type QuaverQueue,
} from '#src/lib/music';
import {
    getPremiumURL,
    getTrackMarkdownLocaleString,
    type QuaverSong,
    settings,
} from '#src/lib/util';
import type { Collection, GuildMember, Snowflake } from 'discord.js';

export default {
    name: 'queueTrackEnd',
    once: false,
    async execute(
        queue: QuaverQueue,
        track: QuaverSong,
        reason: 'cleanup' | 'finished' | 'loadFailed' | 'replaced' | 'stopped',
    ): Promise<void> {
        // Consume recovery ownership before the first await so a replayed trackStart cannot clear it first
        const recovery = queue.player.memory.recoveringTrack;
        const attempts = queue.player.memory.recoveryAttempts;
        const matchesRecoveryTrack =
            Boolean(recovery) &&
            recovery.attempt === queue.playbackAttempt &&
            recovery.encoded === track.encoded &&
            (recovery.id === undefined ||
                track.id === undefined ||
                recovery.id === track.id);
        const withinBudget =
            !attempts ||
            attempts.attempt !== queue.playbackAttempt ||
            attempts.count <= MAX_TRACK_RECOVERY_ATTEMPTS;
        if (
            (reason === 'loadFailed' || reason === 'replaced') &&
            matchesRecoveryTrack
        ) {
            delete queue.player.memory.recoveringTrack;
            if (reason === 'replaced' || withinBudget) {
                return;
            }
        }

        const guild = await QuaverGuild.wrap(queue.player.guild);
        const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
        delete queue.player.memory.skip;

        const isAdTrack = queue.player.isAdTrack(track);

        // Check for premature track ending (likely due to long pause resume issue)
        // If track "finished" but player position is significantly before the track's actual end
        if (
            reason === 'finished' &&
            !isAdTrack &&
            !track.info.isStream &&
            track.info.length > 0
        ) {
            const position = queue.player.position || 0;
            const timeRemaining = track.info.length - position;

            // If more than 10 seconds remain, this is a premature end
            // Check if this happened shortly after resuming from a long pause
            if (timeRemaining > 10000) {
                const timeSinceResume = queue.player.memory.lastResumeTime
                    ? Date.now() - queue.player.memory.lastResumeTime
                    : Infinity;
                const lastPauseDuration = queue.player.memory.lastPauseDuration || 0;

                // If we resumed within the last 30 seconds and were paused for more than 1 minute
                // This is likely the Lavalink resume bug where the audio stream dies
                if (timeSinceResume < 30000 && lastPauseDuration > 60000) {
                    logger.warn(
                        `[G ${guild.id}] Track ended prematurely after long pause (${Math.round(lastPauseDuration / 1000)}s pause, ${Math.round(timeRemaining / 1000)}s remaining) - replaying from position`,
                    );

                    try {
                        // Replay the track from where it was
                        await queue.player.play(track);
                        if (position > 0) {
                            await queue.player.seek(position);
                        }
                        // Clear the resume tracking to prevent repeated replays
                        delete queue.player.memory.lastResumeTime;
                        delete queue.player.memory.lastPauseDuration;
                        return;
                    } catch (error) {
                        logger.error(
                            `[G ${guild.id}] Failed to replay track after premature end:`,
                            error,
                        );
                        // Fall through to normal handling
                    }
                }
            }
        }

        // Handle load failures
        if (reason === 'loadFailed') {
            // If ad failed to load, skip silently
            if (isAdTrack) {
                queue.player.memory.isAdPlaying = false;
                queue.player.memory.adPlaytimeMs = 0;
                await data.guild.set(guild.id, 'ads.playtimeMs', 0);

                // Restore saved filters
                if (queue.player.memory.savedFilters) {
                    // Batch filter updates to prevent UI flickering
                    await queue.player.setBassboost(queue.player.memory.savedFilters.bassboost, true);
                    await queue.player.setNightcore(queue.player.memory.savedFilters.nightcore, true);
                    delete queue.player.memory.savedFilters;

                    // Send single batched web update
                    guild.sendWebUpdate('filterUpdate', {
                        bassboost: queue.player.memory.bassboost,
                        nightcore: queue.player.memory.nightcore,
                    });
                }

                // Advance to next track silently
                await queue.next();
                guild.sendWebUpdate('queueUpdate', queue.player.decorateQueue());
                return;
            }

            // Regular track load failure - show error to user
            logger.warn(`[G ${guild.id}] Track skipped as it failed to load`);
            await queue.player.sendMessage(
                guild.locale(
                    'MUSIC.PLAYER.TRACK_SKIPPED_ERROR',
                    getTrackMarkdownLocaleString(track, showArtist),
                ),
                { type: MessageOptionsBuilderType.Warning },
            );

            // Add failed track to autoplay history to prevent re-recommendation
            if (queue.player.memory.isAutoplayActive && track) {
                if (!queue.player.memory.autoplayHistory) {
                    queue.player.memory.autoplayHistory = [];
                }
                queue.player.memory.autoplayHistory.push(track);

                // Track autoplay failures separately
                queue.player.memory.autoplayFailureCount =
                    (queue.player.memory.autoplayFailureCount || 0) + 1;

                logger.info(`[G ${guild.id}] Autoplay failure count: ${queue.player.memory.autoplayFailureCount}`);

                // Stop autoplay after 5 consecutive failures to prevent loops
                if (queue.player.memory.autoplayFailureCount >= 5) {
                    logger.warn(`[G ${guild.id}] Stopping autoplay due to repeated failures`);
                    queue.player.memory.isAutoplayActive = false;
                    queue.player.memory.autoplayQueue = [];
                    queue.player.memory.autoplayFailureCount = 0;
                }
            }

            queue.player.memory.failureCount =
                (queue.player.memory.failureCount || 0) + 1;

            if (queue.player.memory.failureCount >= 3) {
                await queue.player.clearQueue();
                await queue.player.sendMessage(
                    guild.locale('MUSIC.PLAYER.QUEUE_CLEARED_ERROR'),
                    { type: MessageOptionsBuilderType.Warning },
                );
            }

            // Advance to next track
            const hasNext = await queue.next();
            guild.sendWebUpdate('queueUpdate', queue.player.decorateQueue());
            if (!hasNext) {
                logger.info(`[G ${guild.id}] Queue finished after load failures`);
            }
            return;
        }

        // If ad just finished, clean up ad state
        if (isAdTrack) {
            queue.player.memory.isAdPlaying = false;
            queue.player.memory.adPlaytimeMs = 0;
            await data.guild.set(guild.id, 'ads.playtimeMs', 0);

            // Restore saved filters
            if (queue.player.memory.savedFilters) {
                // Batch filter updates to prevent UI flickering
                await queue.player.setBassboost(queue.player.memory.savedFilters.bassboost, true);
                await queue.player.setNightcore(queue.player.memory.savedFilters.nightcore, true);
                delete queue.player.memory.savedFilters;

                // Send single batched web update
                guild.sendWebUpdate('filterUpdate', {
                    bassboost: queue.player.memory.bassboost,
                    nightcore: queue.player.memory.nightcore,
                });
            }

            // Only advance to next track if the reason warrants it
            if (mayStartNext[reason]) {
                await queue.next();
                guild.sendWebUpdate('queueUpdate', queue.player.decorateQueue());
            } else if (
                reason !== 'stopped' &&
                reason !== 'replaced' &&
                queue.isEmpty &&
                queue.current
            ) {
                // Even if we don't advance, check if queue is empty and emit finish event
                // Only do this if there's a current track (to avoid double-emitting)
                // Don't emit finish for 'stopped' reason as that's used during skip operations
                // where the queue is manually advanced afterward (race condition prevention)
                queue.current = null;
                queue.emit('finish');
                guild.sendWebUpdate('queueUpdate', queue.player.decorateQueue());
            }
            return;
        }

        // Accumulate playtime for regular tracks (not ads)
        // Use elapsed time from trackStartTime to track actual listened duration
        // This prevents issues where player.position is reset to 0 or represents the new track
        if (reason === 'finished' || reason === 'stopped' || reason === 'replaced') {
            // Initialize playtime from database if not in memory
            if (queue.player.memory.adPlaytimeMs === undefined) {
                const dbPlaytime = await data.guild.get<number>(
                    guild.id,
                    'ads.playtimeMs',
                );
                queue.player.memory.adPlaytimeMs = dbPlaytime || 0;
            }

            // Calculate actual listened duration using elapsed time from track start
            // Cap at track length to prevent accumulating more than the track's duration
            const trackStartTime = queue.player.memory.trackStartTime || Date.now();
            const elapsedTime = Date.now() - trackStartTime;
            const trackLength = track.info.length || 0;
            const listenedDuration = Math.min(elapsedTime, trackLength);

            queue.player.memory.adPlaytimeMs += listenedDuration;
            await data.guild.set(
                guild.id,
                'ads.playtimeMs',
                queue.player.memory.adPlaytimeMs,
            );

            // Clean up the trackStartTime
            delete queue.player.memory.trackStartTime;

            // Store the last non-ad track for autoplay seed
            // This needs to happen here because by the time queueFinish fires,
            // queue.last and queue.previous may be cleared
            if (!isAdTrack && track) {
                queue.player.memory.lastPlayedTrack = track;
            }

            // Add track to history when it finishes naturally (not skipped or replaced).
            // Skip ads from history, but include autoplay tracks.
            // Tracks replayed via /previous are not re-added, otherwise /previous
            // would keep replaying the same track forever.
            if (reason === 'finished' && !isAdTrack && !track.fromHistory) {
                if (!queue.player.memory.trackHistory) {
                    queue.player.memory.trackHistory = [];
                }
                // Mark if this was an autoplayed track (requested by the bot, not by a user)
                const trackToAdd = { ...track };
                if (track.requesterId === queue.player.client.user.id) {
                    trackToAdd.wasAutoplay = true;
                }
                queue.player.memory.trackHistory.push(trackToAdd);
                // Keep only last 100 tracks
                if (queue.player.memory.trackHistory.length > 100) {
                    queue.player.memory.trackHistory.shift();
                }
            }
        }

        // Only check for ad insertion when a track finishes naturally
        // (not when user skips, as we don't want to interrupt their action with an ad)
        if (reason === 'finished') {
            const adsConfig = settings.ads;
            const isPremium = await guild.features.checkWhitelisted('premium');

            const shouldPlayAd =
                adsConfig?.enabled &&
                adsConfig.urls.length > 0 &&
                isPremium !== WhitelistStatus.Permanent &&
                isPremium !== WhitelistStatus.Temporary &&
                queue.player.memory.adPlaytimeMs >=
                adsConfig.intervalMinutes * 60 * 1000;

            if (shouldPlayAd) {
                try {
                    // Select random ad URL
                    const randomIndex = Math.floor(
                        Math.random() * adsConfig.urls.length,
                    );
                    const adUrl = adsConfig.urls[randomIndex];

                    // Load the ad track
                    const result =
                        await queue.player.client.music.api.loadTracks(adUrl);

                    if (result.loadType === 'track' && result.data) {
                        const premiumURL = getPremiumURL(guild.id);
                        const adTrack = {
                            ...result.data,
                            isAd: true,
                            info: {
                                ...result.data.info,
                                title: 'Ad Break',
                                author: 'Quaver',
                                uri: premiumURL || undefined,
                                artworkUrl: queue.player.client.user.displayAvatarURL(),
                            },
                            requesterId: queue.player.client.user.id,
                        } as QuaverSong;

                        // Save current filters and disable them for the ad
                        queue.player.memory.savedFilters = {
                            bassboost: queue.player.memory.bassboost,
                            nightcore: queue.player.memory.nightcore,
                        };

                        // Batch filter updates to prevent UI flickering
                        if (queue.player.memory.bassboost) {
                            await queue.player.setBassboost(false, true);
                        }
                        if (queue.player.memory.nightcore) {
                            await queue.player.setNightcore(false, true);
                        }

                        // Send single batched web update only if filters were changed
                        if (queue.player.memory.savedFilters.bassboost || queue.player.memory.savedFilters.nightcore) {
                            guild.sendWebUpdate('filterUpdate', {
                                bassboost: queue.player.memory.bassboost,
                                nightcore: queue.player.memory.nightcore,
                            });
                        }

                        // Mark that an ad is playing
                        queue.player.memory.isAdPlaying = true;
                        // Save current playtime before resetting (for disconnect handling)
                        queue.player.memory.preAdPlaytimeMs = queue.player.memory.adPlaytimeMs;
                        queue.player.memory.adPlaytimeMs = 0;
                        await data.guild.set(guild.id, 'ads.playtimeMs', 0);

                        // Handle loop logic for the finished track before playing ad
                        // This ensures the track isn't lost from the loop cycle
                        if (queue.loop.type === LoopType.Queue) {
                            // Add finished track to previous array for queue loop
                            queue.previous.push(track);

                            // Handle shuffle/alternate with queue loop
                            const transformsActive =
                                queue.player.memory.shuffle || queue.player.memory.alternate;
                            if (transformsActive) {
                                if (queue.player.memory.originalQueue) {
                                    queue.player.memory.originalQueue.push(track);
                                }
                                if (queue.player.memory.shuffledQueue) {
                                    queue.player.memory.shuffledQueue.push(track.id);
                                }
                            }
                        } else if (queue.loop.type === LoopType.Song) {
                            // For song loop, unshift the track back to the queue
                            // so it will be replayed after the ad finishes
                            // Preserve the loop counter by updating queue.last
                            queue.tracks.unshift(track);
                            queue.last = track;
                        }

                        // Set queue.current to the ad track so trackStart displays it correctly
                        queue.current = adTrack;

                        // Play ad directly (NOT through queue)
                        await queue.player.play(adTrack);
                        // Don't advance queue yet - wait for ad to finish
                        return;
                    } else {
                        // Failed to load ad, reset counter
                        queue.player.memory.adPlaytimeMs = 0;
                        await data.guild.set(guild.id, 'ads.playtimeMs', 0);
                    }
                } catch {
                    // Error loading ad, reset counter
                    queue.player.memory.adPlaytimeMs = 0;
                    await data.guild.set(guild.id, 'ads.playtimeMs', 0);
                }
            }
        }

        // Handle loop edge cases
        if (queue.loop.type === LoopType.Song) {
            if (track.info.length <= 15 * 1000) {
                queue.setLoop(LoopType.None);
                await queue.player.sendMessage(
                    guild.locale('MUSIC.PLAYER.LOOP_TRACK_DISABLED'),
                    { type: MessageOptionsBuilderType.Warning },
                );
            }
        }

        if (queue.loop.type === LoopType.Queue) {
            // Check if queue is too short for looping
            const totalDuration = queue.tracks.reduce(
                (a: number, b: QuaverSong): number => a + b.info.length,
                track.info.length,
            );

            if (totalDuration <= 15 * 1000) {
                queue.setLoop(LoopType.None);
                await queue.player.sendMessage(
                    guild.locale('MUSIC.PLAYER.LOOP_QUEUE_DISABLED'),
                    { type: MessageOptionsBuilderType.Warning },
                );
            }

            // Handle shuffle/alternate with queue loop
            const transformsActive =
                queue.player.memory.shuffle || queue.player.memory.alternate;
            if (transformsActive) {
                if (queue.player.memory.originalQueue) {
                    queue.player.memory.originalQueue.push(track);
                }
                if (queue.player.memory.shuffledQueue) {
                    queue.player.memory.shuffledQueue.push(track.id);
                }
            }
        }

        // Clear failure count on successful track
        if (queue.player.memory.failureCount) {
            delete queue.player.memory.failureCount;
        }

        // Clear autoplay failure count on successful track
        if (queue.player.memory.isAutoplayActive && queue.player.memory.autoplayFailureCount) {
            queue.player.memory.autoplayFailureCount = 0;
        }

        // Check if alone in voice channel
        let voiceChannel = guild.channels.cache.get(
            queue.player.voice.channelId,
        );

        // If channel is not in cache, try to fetch it
        if (!voiceChannel) {
            try {
                voiceChannel = await guild.channels.fetch(
                    queue.player.voice.channelId,
                );
            } catch (error) {
                // Channel might have been deleted or we lack permissions
                // Default to not disconnecting to avoid accidental disconnections
                logger.warn(
                    `[G ${guild.id}] Could not fetch voice channel ${queue.player.voice.channelId}, assuming users are present:`,
                    error,
                );
            }
        }

        const members = voiceChannel?.members as Collection<
            Snowflake,
            GuildMember
        >;

        // Only disconnect if we can confirm there are no non-bot members
        // If members is undefined (channel not found), don't disconnect
        if (
            members &&
            !members.some((m): boolean => !m.user.bot) &&
            !(
                (await guild.settings.get<boolean>('stay.enabled')) &&
                (await guild.features.isFeatureActive('stay'))
            )
        ) {
            logger.info(`[G ${guild.id}] Disconnecting (alone)`);
            await queue.player.sendMessage(
                guild.locale('MUSIC.DISCONNECT.ALONE.DISCONNECTED.DEFAULT'),
                { type: MessageOptionsBuilderType.Warning },
            );
            await queue.player.disconnect();
            return;
        }

        // Advance to next track only if the reason warrants it
        if (mayStartNext[reason]) {
            // If autoplay is active and main queue is empty, add next autoplay track
            if (
                queue.player.memory.isAutoplayActive &&
                queue.isEmpty &&
                queue.player.memory.autoplayQueue?.length > 0
            ) {
                const nextAutoplayTrack = queue.player.memory.autoplayQueue.shift();
                if (nextAutoplayTrack) {
                    queue.add(nextAutoplayTrack);

                    // Add to history for deduplication
                    if (!queue.player.memory.autoplayHistory) {
                        queue.player.memory.autoplayHistory = [];
                    }
                    if (track) {
                        queue.player.memory.autoplayHistory.push(track);
                    }
                }
            }

            const hasNext = await queue.next();
            guild.sendWebUpdate('queueUpdate', queue.player.decorateQueue());
            if (!hasNext) {
                logger.info(`[G ${guild.id}] Queue finished`);
            }
        } else if (
            reason !== 'stopped' &&
            reason !== 'replaced' &&
            queue.isEmpty &&
            queue.current
        ) {
            // Even if we don't advance, check if queue is empty and emit finish event
            // Only do this if there's a current track (to avoid double-emitting)
            // Don't emit finish for 'stopped' or 'replaced' reasons as playback is
            // either manually advanced afterward or already replaced by another track
            queue.current = null;
            queue.emit('finish');
            guild.sendWebUpdate('queueUpdate', queue.player.decorateQueue());
        }
    },
};
