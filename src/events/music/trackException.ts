import { MessageOptionsBuilderType } from '#src/lib';
import { QuaverGuild } from '#src/lib/guild';
import { logger } from '#src/lib/logger';
import type { QuaverPlayer } from '#src/lib/music';
import { getTrackMarkdownLocaleString } from '#src/lib/util';

export default {
    name: 'trackException',
    once: false,
    async execute(
        player: QuaverPlayer,
        data: {
            exception: {
                message: string | null;
                severity: string;
                cause: string;
            };
        },
    ): Promise<void> {
        const message = data.exception.message ?? '';
        const currentTrack = player.queue.current;
        const currentPosition = player.position || 0;

        // Check if this is a false positive from resuming after a long pause
        // If the player was paused for a long time, exceptions on resume are often spurious
        const timeSinceResume = player.memory.lastResumeTime
            ? Date.now() - player.memory.lastResumeTime
            : Infinity;
        const lastPauseDuration = player.memory.lastPauseDuration || 0;

        const isPostPauseException =
            Boolean(currentTrack) &&
            timeSinceResume < 30000 &&
            lastPauseDuration > 60000 &&
            (data.exception.cause === 'java.net.SocketTimeoutException' ||
                data.exception.cause === 'java.io.IOException' ||
                data.exception.cause === 'java.io.EOFException' ||
                message.includes('timeout') ||
                message.includes('timed out') ||
                message.includes('EOF'));

        // Check if this is a recoverable error (e.g., timeout, network issue)
        const isRecoverable =
            Boolean(currentTrack) &&
            (data.exception.cause === 'java.net.SocketTimeoutException' ||
                data.exception.cause === 'java.io.IOException' ||
                message.includes('timeout') ||
                message.includes('timed out') ||
                (data.exception.severity.toLowerCase() === 'common' &&
                    currentPosition > 10000));

        // Mark recovery synchronously before any await so an in-flight loadFailed event is suppressed
        let recoveryToken: symbol | undefined;
        if (currentTrack && (isPostPauseException || isRecoverable)) {
            recoveryToken = Symbol('trackExceptionRecovery');
            player.memory.recoveringTrack = {
                token: recoveryToken,
                id: currentTrack.id,
                encoded: currentTrack.encoded,
            };
        }

        const guild = await QuaverGuild.wrap(player.guild);
        const showArtist =
            (await guild.settings.get<boolean>('showartist')) ?? true;

        logger.error(
            `[G ${guild.id}] Track exception: ${data.exception.severity} - ${message} (${data.exception.cause})`,
        );

        if (!currentTrack) {
            logger.warn(
                `[G ${guild.id}] No current track during exception, skipping`,
            );
            return;
        }

        if (!isPostPauseException && !isRecoverable) {
            // Non-recoverable exception; TrackEndEvent (loadFailed) handles warning & queue advancement
            return;
        }

        if (
            player.queue.current?.id !== currentTrack.id ||
            player.queue.current?.encoded !== currentTrack.encoded
        ) {
            if (player.memory.recoveringTrack?.token === recoveryToken) {
                delete player.memory.recoveringTrack;
            }
            return;
        }

        const recoverPosition = isPostPauseException
            ? currentPosition
            : currentPosition > 5000
              ? currentPosition - 5000
              : currentPosition;

        try {
            logger.info(
                isPostPauseException
                    ? `[G ${guild.id}] Track exception after long pause (${Math.round(lastPauseDuration / 1000)}s pause, ${Math.round(timeSinceResume / 1000)}s since resume), attempting recovery`
                    : `[G ${guild.id}] Attempting to recover from exception at position ${currentPosition}ms`,
            );

            player.queue.suppressNextTrackStart = true;
            await player.play(
                currentTrack,
                recoverPosition > 0 ? { position: recoverPosition } : {},
            );

            logger.info(
                isPostPauseException
                    ? `[G ${guild.id}] Successfully recovered from post-pause exception`
                    : `[G ${guild.id}] Successfully recovered from exception`,
            );
            return;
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
            logger.error(
                isPostPauseException
                    ? `[G ${guild.id}] Failed to recover from post-pause exception:`
                    : `[G ${guild.id}] Failed to recover from exception:`,
                error,
            );
        }

        // Recovery failed - skip to next track
        await player.sendMessage(
            guild.locale(
                'MUSIC.PLAYER.TRACK_SKIPPED_ERROR',
                getTrackMarkdownLocaleString(currentTrack, showArtist),
            ),
            { type: MessageOptionsBuilderType.Warning },
        );

        player.memory.failureCount = (player.memory.failureCount || 0) + 1;

        if (player.memory.failureCount >= 3) {
            await player.clearQueue();
            await player.sendMessage(
                guild.locale('MUSIC.PLAYER.QUEUE_CLEARED_ERROR'),
                { type: MessageOptionsBuilderType.Warning },
            );
        }

        await player.queue.next(true);
    },
};
