import { MessageOptionsBuilderType } from '#src/lib';
import { QuaverGuild } from '#src/lib/guild';
import { logger } from '#src/lib/logger';
import type { QuaverPlayer } from '#src/lib/music';
import { getTrackMarkdownLocaleString } from '#src/lib/util';

export default {
    name: 'trackStuck',
    once: false,
    async execute(player: QuaverPlayer, data: { thresholdMs: number }): Promise<void> {
        const guild = await QuaverGuild.wrap(player.guild);
        const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;

        logger.warn(
            `[G ${guild.id}] Track stuck (threshold: ${data.thresholdMs}ms) - attempting recovery`,
        );

        if (!player.queue.current) {
            logger.warn(`[G ${guild.id}] No current track to recover, skipping`);
            return;
        }

        const currentTrack = player.queue.current;
        const currentPosition = player.position || 0;

        // Check if this is a false positive from resuming after a long pause
        // If the player was paused and just resumed, the track may appear stuck but is actually fine
        const timeSinceResume = player.memory.lastResumeTime
            ? Date.now() - player.memory.lastResumeTime
            : Infinity;
        const lastPauseDuration = player.memory.lastPauseDuration || 0;

        // If stuck event occurred within 30 seconds of resuming from a long pause (>1 minute)
        // and the pause duration exceeds the stuck threshold, this is likely a false positive
        if (timeSinceResume < 30000 && lastPauseDuration > data.thresholdMs) {
            logger.info(
                `[G ${guild.id}] Track stuck event after long pause (${Math.round(lastPauseDuration / 1000)}s pause, ${Math.round(timeSinceResume / 1000)}s since resume), ignoring as false positive`,
            );
            return;
        }

        // Try to recover by re-playing the track from the current position
        const recoverPosition =
            currentPosition > 5000 ? currentPosition - 5000 : currentPosition;
        const recoveryToken = Symbol('trackStuckRecovery');
        try {
            logger.info(
                `[G ${guild.id}] Attempting to recover stuck track at position ${currentPosition}ms`,
            );

            player.memory.recoveringTrack = {
                token: recoveryToken,
                id: currentTrack.id,
                encoded: currentTrack.encoded,
            };
            player.queue.suppressNextTrackStart = true;
            await player.play(
                currentTrack,
                recoverPosition > 0 ? { position: recoverPosition } : {},
            );

            logger.info(`[G ${guild.id}] Successfully recovered stuck track`);
        } catch (error) {
            if (player.memory.recoveringTrack?.token === recoveryToken) {
                delete player.memory.recoveringTrack;
            }
            if (
                !player.memory.recoveringTrack ||
                player.memory.recoveringTrack.token === recoveryToken
            ) {
                player.queue.suppressNextTrackStart = false;
            }
            // Recovery failed - skip to next track
            logger.error(
                `[G ${guild.id}] Failed to recover stuck track, skipping:`,
                error,
            );

            await player.sendMessage(
                guild.locale(
                    'MUSIC.PLAYER.TRACK_SKIPPED_ERROR',
                    getTrackMarkdownLocaleString(currentTrack, showArtist),
                ),
                { type: MessageOptionsBuilderType.Warning },
            );

            // Skip to next track
            await player.queue.next(true);
        }
    },
};
