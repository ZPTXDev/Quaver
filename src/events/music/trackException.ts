import { MessageOptionsBuilderType } from '#src/lib';
import { QuaverGuild } from '#src/lib/guild';
import { logger } from '#src/lib/logger';
import {
    MAX_TRACK_RECOVERY_ATTEMPTS,
    type QuaverPlayer,
} from '#src/lib/music';
import { getTrackMarkdownLocaleString, type QuaverSong } from '#src/lib/util';

function matchesTrack(
    track: QuaverSong | null | undefined,
    target: { id?: string; encoded: string },
): boolean {
    if (!track || track.encoded !== target.encoded) {
        return false;
    }
    return (
        target.id === undefined ||
        track.id === undefined ||
        track.id === target.id
    );
}

function getPriorRecoveryAttempts(
    player: QuaverPlayer,
    attempt: number,
    track: QuaverSong,
): number {
    const record = player.memory.recoveryAttempts;
    if (!record || record.attempt !== attempt || !matchesTrack(track, record)) {
        return 0;
    }
    return record.count;
}

async function handleRecoveryFailure(
    player: QuaverPlayer,
    currentTrack: QuaverSong,
    attempt: number,
): Promise<void> {
    const isOwned = (): boolean =>
        player.queue.playbackAttempt === attempt &&
        matchesTrack(player.queue.current, currentTrack);
    if (!isOwned()) {
        return;
    }

    const guildId = player.guild.id;
    let wrappedGuild: Awaited<ReturnType<typeof QuaverGuild.wrap>> | null = null;
    try {
        wrappedGuild = await QuaverGuild.wrap(player.guild);
        let showArtist = true;
        try {
            showArtist =
                (await wrappedGuild.settings.get<boolean>('showartist')) ?? true;
        } catch (settingsError) {
            logger.warn(
                `[G ${guildId}] Failed to read showartist setting during exception fallback:`,
                settingsError,
            );
        }
        if (!isOwned()) {
            return;
        }
        await player.sendMessage(
            wrappedGuild.locale(
                'MUSIC.PLAYER.TRACK_SKIPPED_ERROR',
                getTrackMarkdownLocaleString(currentTrack, showArtist),
            ),
            { type: MessageOptionsBuilderType.Warning },
        );
    } catch (error) {
        logger.warn(
            `[G ${guildId}] Failed to send track skipped warning:`,
            error,
        );
    }

    if (!isOwned()) {
        return;
    }

    player.memory.failureCount = (player.memory.failureCount || 0) + 1;

    if (player.memory.failureCount >= 3) {
        await player.clearQueue();
        if (wrappedGuild) {
            try {
                await player.sendMessage(
                    wrappedGuild.locale('MUSIC.PLAYER.QUEUE_CLEARED_ERROR'),
                    { type: MessageOptionsBuilderType.Warning },
                );
            } catch (error) {
                logger.warn(
                    `[G ${guildId}] Failed to send queue cleared warning:`,
                    error,
                );
            }
        }
        if (!isOwned()) {
            return;
        }
    }

    await player.queue.next(true);
}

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
        const guildId = player.guild.id;
        const message = data.exception.message ?? '';
        const currentTrack = player.queue.current;
        const attempt = player.queue.playbackAttempt;
        const currentPosition = player.position || 0;

        logger.error(
            `[G ${guildId}] Track exception: ${data.exception.severity} - ${message} (${data.exception.cause})`,
        );

        if (!currentTrack) {
            logger.warn(
                `[G ${guildId}] No current track during exception, skipping`,
            );
            return;
        }

        // Check if this is a false positive from resuming after a long pause
        // If the player was paused for a long time, exceptions on resume are often spurious
        const timeSinceResume = player.memory.lastResumeTime
            ? Date.now() - player.memory.lastResumeTime
            : Infinity;
        const lastPauseDuration = player.memory.lastPauseDuration || 0;

        const isPostPauseException =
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
            data.exception.cause === 'java.net.SocketTimeoutException' ||
            data.exception.cause === 'java.io.IOException' ||
            message.includes('timeout') ||
            message.includes('timed out') ||
            (data.exception.severity.toLowerCase() === 'common' &&
                currentPosition > 10000);

        if (!isPostPauseException && !isRecoverable) {
            // Non-recoverable exception; TrackEndEvent (loadFailed) handles warning & queue advancement
            return;
        }

        const priorAttempts = getPriorRecoveryAttempts(
            player,
            attempt,
            currentTrack,
        );
        if (priorAttempts >= MAX_TRACK_RECOVERY_ATTEMPTS) {
            logger.warn(
                `[G ${guildId}] Track recovery limit reached (${priorAttempts}/${MAX_TRACK_RECOVERY_ATTEMPTS}), delegating to load failure handling`,
            );
            return;
        }

        // Mark recovery synchronously before any await so an in-flight loadFailed event is suppressed
        const recoveryToken = Symbol('trackExceptionRecovery');
        player.memory.recoveryAttempts = {
            attempt,
            id: currentTrack.id,
            encoded: currentTrack.encoded,
            count: priorAttempts + 1,
        };
        player.memory.recoveringTrack = {
            token: recoveryToken,
            attempt,
            id: currentTrack.id,
            encoded: currentTrack.encoded,
        };
        player.queue.suppressNextTrackStart = true;

        const recoverPosition = isPostPauseException
            ? currentPosition
            : currentPosition > 5000
              ? currentPosition - 5000
              : currentPosition;

        try {
            logger.info(
                isPostPauseException
                    ? `[G ${guildId}] Track exception after long pause (${Math.round(lastPauseDuration / 1000)}s pause, ${Math.round(timeSinceResume / 1000)}s since resume), attempting recovery`
                    : `[G ${guildId}] Attempting to recover from exception at position ${currentPosition}ms`,
            );

            await player.play(
                currentTrack,
                recoverPosition > 0 ? { position: recoverPosition } : {},
            );

            logger.info(
                isPostPauseException
                    ? `[G ${guildId}] Successfully recovered from post-pause exception`
                    : `[G ${guildId}] Successfully recovered from exception`,
            );
            return;
        } catch (error) {
            const isOwned =
                player.queue.playbackAttempt === attempt &&
                matchesTrack(player.queue.current, currentTrack);
            if (player.memory.recoveringTrack?.token === recoveryToken) {
                delete player.memory.recoveringTrack;
            }
            if (isOwned && !player.memory.recoveringTrack) {
                player.queue.suppressNextTrackStart = false;
            }
            logger.error(
                isPostPauseException
                    ? `[G ${guildId}] Failed to recover from post-pause exception:`
                    : `[G ${guildId}] Failed to recover from exception:`,
                error,
            );
        }

        await handleRecoveryFailure(player, currentTrack, attempt);
    },
};
