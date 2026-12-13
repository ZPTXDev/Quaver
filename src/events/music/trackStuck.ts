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
    if (
        !record ||
        record.attempt !== attempt ||
        !matchesTrack(track, record)
    ) {
        return 0;
    }
    return record.count;
}

async function handleStuckFallback(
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
    try {
        const guild = await QuaverGuild.wrap(player.guild);
        let showArtist = true;
        try {
            showArtist =
                (await guild.settings.get<boolean>('showartist')) ?? true;
        } catch (settingsError) {
            logger.warn(
                `[G ${guildId}] Failed to read showartist setting during stuck fallback:`,
                settingsError,
            );
        }
        if (!isOwned()) {
            return;
        }
        await player.sendMessage(
            guild.locale(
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

    await player.queue.next(true);
}

export default {
    name: 'trackStuck',
    once: false,
    async execute(
        player: QuaverPlayer,
        data: { thresholdMs: number },
    ): Promise<void> {
        const guildId = player.guild.id;
        const currentTrack = player.queue.current;
        const attempt = player.queue.playbackAttempt;
        const currentPosition = player.position || 0;

        logger.warn(
            `[G ${guildId}] Track stuck (threshold: ${data.thresholdMs}ms) - attempting recovery`,
        );

        if (!currentTrack) {
            logger.warn(
                `[G ${guildId}] No current track to recover, skipping`,
            );
            return;
        }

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
                `[G ${guildId}] Track stuck event after long pause (${Math.round(lastPauseDuration / 1000)}s pause, ${Math.round(timeSinceResume / 1000)}s since resume), ignoring as false positive`,
            );
            return;
        }

        const priorAttempts = getPriorRecoveryAttempts(
            player,
            attempt,
            currentTrack,
        );
        if (priorAttempts >= MAX_TRACK_RECOVERY_ATTEMPTS) {
            logger.warn(
                `[G ${guildId}] Track stuck recovery limit reached (${priorAttempts}/${MAX_TRACK_RECOVERY_ATTEMPTS}), skipping`,
            );
            await handleStuckFallback(player, currentTrack, attempt);
            return;
        }

        // Try to recover by re-playing the track from the current position
        const recoverPosition =
            currentPosition > 5000 ? currentPosition - 5000 : currentPosition;
        const recoveryToken = Symbol('trackStuckRecovery');
        try {
            logger.info(
                `[G ${guildId}] Attempting to recover stuck track at position ${currentPosition}ms`,
            );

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
            await player.play(
                currentTrack,
                recoverPosition > 0 ? { position: recoverPosition } : {},
            );

            logger.info(`[G ${guildId}] Successfully recovered stuck track`);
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
            // Recovery failed - skip to next track
            logger.error(
                `[G ${guildId}] Failed to recover stuck track, skipping:`,
                error,
            );
        }

        await handleStuckFallback(player, currentTrack, attempt);
    },
};
