import { MessageOptionsBuilderType, type QuaverClient } from '#src/lib';
import { data } from '#src/lib/data';
import type { Initialized } from '#src/lib/guild';
import { QuaverGuild } from '#src/lib/guild';
import { logger } from '#src/lib/logger';
import type { PlayerStatesRecord, QuaverPlayerJSON } from '#src/lib/music';
import { PlayerStateManager } from '#src/lib/music';
import type { QuaverChannels } from '#src/lib/util';
import { settings } from '#src/lib/util';
import type { Guild } from 'discord.js';
import { get } from 'lodash-es';

interface RestoreOutcome {
    restored: boolean;
    error?: unknown;
}

const guildRestoreCleanups = new Map<string, Promise<void>>();

export async function waitForGuildRestoreCleanup(
    guildId: string,
): Promise<void> {
    const pending = guildRestoreCleanups.get(guildId);
    if (pending) {
        await pending;
    }
}

async function rollbackPartialRestorePlayer(
    client: QuaverClient,
    guildId: string,
    partial: Awaited<ReturnType<QuaverClient['music']['players']['createFromJSON']>>,
): Promise<void> {
    const previous = guildRestoreCleanups.get(guildId);
    let release!: () => void;
    const cleanupPromise = new Promise<void>((resolve): void => {
        release = resolve;
    });
    guildRestoreCleanups.set(guildId, cleanupPromise);

    try {
        if (previous) {
            await previous.catch((): void => undefined);
        }
        const player = partial as unknown as {
            timeout?: {
                standard?: ReturnType<typeof setTimeout>;
                pause?: ReturnType<typeof setTimeout>;
            };
            voice?: { disconnect?: () => void };
            api?: { remove?: () => Promise<unknown> };
        };
        if (player.timeout?.standard) {
            clearTimeout(player.timeout.standard);
        }
        if (player.timeout?.pause) {
            clearTimeout(player.timeout.pause);
        }

        const players = client.music?.players as
            | {
                  cache?: Map<string, unknown>;
                  detachPlayerIfSame?: (gid: string, target: unknown) => void;
              }
            | undefined;
        if (players?.cache?.get(guildId) === partial) {
            try {
                player.voice?.disconnect?.();
            } catch {
                // ignore partial voice cleanup error
            }
            if (typeof player.api?.remove === 'function') {
                await player.api.remove().catch((): void => undefined);
            }
            if (players.cache?.get(guildId) === partial) {
                players.cache.delete(guildId);
            }
            players.detachPlayerIfSame?.(guildId, partial);
        }
    } finally {
        release();
        if (guildRestoreCleanups.get(guildId) === cleanupPromise) {
            guildRestoreCleanups.delete(guildId);
        }
    }
}

async function restorePlayerWithOutcome(
    guild: QuaverGuild<Initialized> & Guild,
    snapshot: QuaverPlayerJSON,
    resumed: boolean,
): Promise<RestoreOutcome> {
    const playersCache = guild.client.music?.players.cache;
    const hadExistingPlayer = Boolean(playersCache?.has(guild.id));
    let createdPlayer: Awaited<
        ReturnType<typeof guild.client.music.players.createFromJSON>
    > | null = null;
    try {
        if (!snapshot.voiceChannelId) return { restored: false };
        const player = await guild.client.music.players.createFromJSON(
            guild,
            snapshot,
            resumed,
        );
        if (!hadExistingPlayer) {
            createdPlayer = player;
        }
        const sessionMatches =
            !player.node?.ws?.session?.id ||
            !player.api?.session?.id ||
            player.node.ws.session.id === player.api.session.id;
        const actuallyResumed =
            resumed &&
            player.restoredFromResumedSession !== false &&
            sessionMatches;

        await player.sendMessage(guild.locale('MUSIC.PLAYER.RESTORING'), {
            type: MessageOptionsBuilderType.Success,
        });

        // Connect to voice channel first
        player.voice.connect(snapshot.voiceChannelId, {
            deafened: true,
        });

        // Auto-unpause if the pause was initiated by the bot (e.g., due to inactivity)
        // This must happen before handling resumed state to ensure proper playback resumption
        let wasAutoUnpaused = false;
        let shouldStayPaused = false;
        let lastPauseActor: { id: string; tag: string } | null = null;
        try {
            if (snapshot.paused) {
                const lastPause = Array.isArray(snapshot.sessionLogs)
                    ? [...snapshot.sessionLogs]
                          .reverse()
                          .find((l): boolean => l.action === 'PAUSE')
                    : undefined;

                if (lastPause && !lastPause.userId && !lastPause.userTag) {
                    // Bot pause: no userId/userTag (regardless of age)
                    await player.setPause(false);
                    wasAutoUnpaused = true;
                    logger.info(
                        `[G ${guild.id}] Unpaused restored player (bot-initiated pause)`,
                    );
                } else {
                    // Human-initiated pause (or unknown): should stay paused
                    shouldStayPaused = true;
                    player.restoredPaused = true;
                    if (lastPause?.userId) {
                        lastPauseActor = {
                            id: lastPause.userId,
                            tag: lastPause.userTag ?? lastPause.userId,
                        };
                    }
                    logger.info(
                        `[G ${guild.id}] Retaining paused state (human-initiated)`,
                    );
                }
            }
        } catch (err) {
            // don't fail the whole restore if unpause fails; log and continue
            logger.warn(
                `[G ${guild.id}] Failed to auto-unpause restored player: ${err instanceof Error ? err.message : String(err)}`,
            );
        }

        // Check if the current track is an ad and skip it
        // Also check memory.isAdPlaying since toJSON sets queue.current to null for ads
        const isAdTrack =
            snapshot.queue.current?.isAd === true ||
            snapshot.memory.isAdPlaying;
        if (isAdTrack) {
            // Clean up ad state before advancing (mirror trackEnd ad cleanup path)
            player.memory.isAdPlaying = false;
            player.memory.adPlaytimeMs = 0;
            await data.guild.set(guild.id, 'ads.playtimeMs', 0);

            // Restore saved filters
            if (player.memory.savedFilters) {
                await player.setBassboost(player.memory.savedFilters.bassboost);
                await player.setNightcore(player.memory.savedFilters.nightcore);
                delete player.memory.savedFilters;
            }

            // If resumed, stop the current track (Lavalink already started it)
            if (actuallyResumed && player.playing) {
                await player.stop();
            }
            // Advance to the next track
            await player.queue.start();
        } else if (!actuallyResumed) {
            // Normal restoration for non-ad tracks (not resumed)
            if (snapshot.queue.current && (snapshot.paused || snapshot.playing)) {
                await player.play(snapshot.queue.current);
            }
            if (snapshot.position > 0) {
                await player.seekTo(snapshot.position);
            }
            // If human paused it, pause the player again after starting
            if (shouldStayPaused && snapshot.queue.current) {
                await player.setPause(true, lastPauseActor);
            }
        } else if (wasAutoUnpaused && snapshot.queue.current) {
            // When resumed and we just auto-unpaused, ensure the current track starts playing
            // Lavalink has already positioned the track, but we need to ensure it's actually playing
            if (!player.playing || player.paused) {
                // Don't call queue.start() - it would shift a track from the queue
                // Instead just resume playback since Lavalink already has the track loaded
                await player.resume();
            }
        } else if (
            !shouldStayPaused &&
            !player.playing &&
            player.queue.tracks.length > 0
        ) {
            // When resumed=true, Lavalink has already positioned the track correctly
            // If there's no current track but there are queued tracks, start the next one
            // Only do this if we're not supposed to stay paused
            if (!player.queue.current) {
                await player.queue.start();
            } else {
                // Current track exists but not playing - just resume instead of advancing queue
                await player.resume();
            }
        }

        // Ensure a human-paused session stays paused even when resumed from Lavalink
        if (shouldStayPaused && !player.paused) {
            await player.setPause(true, lastPauseActor);
        }

        // Send pause notification if the player should stay paused
        if (shouldStayPaused && player.paused) {
            await player.sendMessage(
                guild.locale('CMD.PAUSE.RESPONSE.SUCCESS'),
                {
                    type: MessageOptionsBuilderType.Success,
                },
            );
        }

        // Set timeout if queue is empty after restoration
        if (!player.queue.current && player.queue.tracks.length === 0) {
            if (
                (await guild.settings.get<boolean>('stay.enabled')) &&
                (await guild.features.isFeatureActive('stay'))
            ) {
                await player.sendMessage(guild.locale('MUSIC.QUEUE.EMPTY'));
            } else if (!player.timeout.pause) {
                logger.info(
                    `[G ${guild.id}] Setting timeout after restoration with empty queue`,
                );
                if (player.timeout.standard) {
                    clearTimeout(player.timeout.standard);
                }
                player.timeout.standard = setTimeout(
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
                    player,
                    guild,
                );
                player.timeout.end = Date.now() + 30 * 60 * 1000;
                guild.sendWebUpdate('timeoutUpdate', player.timeout.end);
                await player.sendMessage(
                    `${guild.locale('MUSIC.QUEUE.EMPTY')} ${guild.locale(
                        'MUSIC.DISCONNECT.INACTIVITY.WARNING',
                        (Math.floor(Date.now() / 1000) + 30 * 60).toString(),
                    )}`,
                    { type: MessageOptionsBuilderType.Warning },
                );
            }
        }

        logger.info(
            `[G ${guild.id}] Player restored from saved state (resumed = ${actuallyResumed})`,
        );
        return { restored: true };
    } catch (error) {
        if (!hadExistingPlayer && playersCache) {
            const partial = createdPlayer ?? playersCache.get(guild.id) ?? null;
            if (partial && playersCache.get(guild.id) === partial) {
                await rollbackPartialRestorePlayer(
                    guild.client,
                    guild.id,
                    partial,
                );
            }
        }
        logger.error(`[G ${guild.id}] Failed to restore player`, error);
        return { restored: false, error };
    }
}

async function restorePlayer(
    guild: QuaverGuild<Initialized> & Guild,
    snapshot: QuaverPlayerJSON,
    resumed: boolean,
): Promise<boolean> {
    const outcome = await restorePlayerWithOutcome(guild, snapshot, resumed);
    return outcome.restored;
}

interface SecondaryRecoveryRequest {
    client: QuaverClient;
    resumed: boolean;
}

const MAX_CONNECTED_RECOVERY_RETRIES = 5;
const BASE_RECOVERY_BACKOFF_MS = 2000;
const MAX_RECOVERY_BACKOFF_MS = 30000;

let secondaryRecoveryActive = false;
let pendingSecondaryRecovery: SecondaryRecoveryRequest | null = null;
let secondaryRecoveryRetryRegistered = false;
let pendingRetryRequest: SecondaryRecoveryRequest | null = null;
let secondaryRecoveryBackoffTimer: ReturnType<typeof setTimeout> | null = null;
let secondaryRecoveryBackoffAttempt = 0;

function clearSecondaryRecoveryBackoff(): void {
    if (secondaryRecoveryBackoffTimer) {
        clearTimeout(secondaryRecoveryBackoffTimer);
        secondaryRecoveryBackoffTimer = null;
    }
}

function getSnapshotEntries(
    states: PlayerStatesRecord,
): Array<[string, QuaverPlayerJSON]> {
    return Object.entries(states).filter(
        (entry): entry is [string, QuaverPlayerJSON] =>
            Boolean(entry[1] && typeof entry[1] === 'object'),
    );
}

function isCoordinatorInterruption(
    client: QuaverClient,
    error?: unknown,
): boolean {
    if (client.multiInstanceWorker && !client.multiInstanceWorker.isReady) {
        return true;
    }
    if (error instanceof Error) {
        return (
            error.message.includes('Main instance data request timed out') ||
            error.message.includes('Remote data ')
        );
    }
    return false;
}

function scheduleSecondaryRecoveryOnReady(
    client: QuaverClient,
    resumed: boolean,
): void {
    if (!client.multiInstanceWorker) return;
    clearSecondaryRecoveryBackoff();
    secondaryRecoveryBackoffAttempt = 0;
    pendingRetryRequest = { client, resumed };
    if (secondaryRecoveryRetryRegistered) return;
    secondaryRecoveryRetryRegistered = true;
    client.multiInstanceWorker.onReadyOnce((): void => {
        secondaryRecoveryRetryRegistered = false;
        const req = pendingRetryRequest;
        pendingRetryRequest = null;
        if (!req) return;
        void runSecondaryRecovery(req.client, req.resumed);
    });
}

function scheduleSecondaryRecoveryBackoff(
    client: QuaverClient,
    resumed: boolean,
    delayMs: number,
): void {
    clearSecondaryRecoveryBackoff();
    pendingRetryRequest = { client, resumed };
    secondaryRecoveryBackoffTimer = setTimeout((): void => {
        secondaryRecoveryBackoffTimer = null;
        const req = pendingRetryRequest;
        pendingRetryRequest = null;
        if (!req) return;
        void runSecondaryRecovery(req.client, req.resumed);
    }, delayMs);
    secondaryRecoveryBackoffTimer.unref?.();
}

async function runSecondaryRecovery(
    client: QuaverClient,
    resumed: boolean,
): Promise<void> {
    clearSecondaryRecoveryBackoff();
    if (secondaryRecoveryRetryRegistered) {
        pendingRetryRequest = { client, resumed };
        if (client.multiInstanceWorker && !client.multiInstanceWorker.isReady) {
            return;
        }
    }
    pendingSecondaryRecovery = { client, resumed };
    if (secondaryRecoveryActive) return;

    secondaryRecoveryActive = true;
    try {
        while (pendingSecondaryRecovery) {
            const req = pendingSecondaryRecovery;
            pendingSecondaryRecovery = null;
            await executeSecondaryRecoveryPass(req.client, req.resumed);
        }
    } finally {
        secondaryRecoveryActive = false;
    }
}

async function executeSecondaryRecoveryPass(
    client: QuaverClient,
    resumed: boolean,
): Promise<void> {
    if (!settings.sessionRecovery?.enabled || !client.music?.ws?.session) {
        return;
    }
    const stateManager = new PlayerStateManager();
    const states = await stateManager.read();
    if (!stateManager.shouldRestore(states)) {
        await stateManager.delete();
        return;
    }

    const entries = getSnapshotEntries(states);
    if (entries.length === 0) {
        secondaryRecoveryBackoffAttempt = 0;
        await stateManager.delete();
        return;
    }

    const sessionIdBeforeWait = client.music?.ws?.session?.id ?? null;
    const ready = await client.multiInstanceWorker?.waitUntilReady(
        settings.multiInstance?.requestTimeoutMs ?? 15000,
    );
    let effectiveResumed = resumed;
    if (pendingSecondaryRecovery) {
        effectiveResumed = pendingSecondaryRecovery.resumed;
        pendingSecondaryRecovery = null;
    }
    if (
        effectiveResumed &&
        sessionIdBeforeWait &&
        client.music?.ws?.session?.id !== sessionIdBeforeWait
    ) {
        effectiveResumed = false;
    }
    if (!ready) {
        logger.warn(
            'Coordinator not ready; retaining secondary session recovery snapshot and scheduling retry upon registration.',
        );
        scheduleSecondaryRecoveryOnReady(client, effectiveResumed);
        return;
    }

    let restoredCount = 0;
    let interruptedByCoordinator = false;
    let hadNonCoordinatorFailure = false;

    for (const [guildId, snapshot] of entries) {
        if (client.multiInstanceWorker && !client.multiInstanceWorker.isReady) {
            interruptedByCoordinator = true;
            break;
        }
        const discordGuild = client.guilds.cache.get(guildId);
        if (!discordGuild || client.music?.players.cache.has(guildId)) {
            delete states[guildId];
            continue;
        }
        try {
            const guild = await QuaverGuild.wrap(discordGuild);
            const outcome = await restorePlayerWithOutcome(
                guild,
                snapshot,
                effectiveResumed,
            );
            if (outcome.restored) {
                restoredCount++;
                delete states[guildId];
            } else if (isCoordinatorInterruption(client, outcome.error)) {
                interruptedByCoordinator = true;
                break;
            } else {
                hadNonCoordinatorFailure = true;
            }
        } catch (error) {
            if (isCoordinatorInterruption(client, error)) {
                interruptedByCoordinator = true;
                break;
            }
            hadNonCoordinatorFailure = true;
            logger.error(
                `[G ${guildId}] Failed to wrap or restore secondary player`,
                error,
            );
        }
    }

    if (restoredCount > 0) {
        secondaryRecoveryBackoffAttempt = 0;
        await client.multiInstanceWorker?.reconcileActivePlayerSettings();
    }

    const remaining = getSnapshotEntries(states);
    if (remaining.length === 0) {
        secondaryRecoveryBackoffAttempt = 0;
        await stateManager.delete();
        return;
    }

    if (hadNonCoordinatorFailure && !interruptedByCoordinator) {
        states.attempts = (states.attempts ?? 0) + 1;
    }

    let saveFailed = false;
    try {
        await stateManager.save(states);
    } catch (error) {
        saveFailed = true;
        logger.error(
            'Failed saving remaining secondary recovery snapshot; preserving last valid snapshot on disk.',
            error,
        );
    }

    const shouldRetryOnDisconnect =
        !client.multiInstanceWorker?.isReady &&
        (interruptedByCoordinator ||
            saveFailed ||
            stateManager.shouldRestore(states));
    if (shouldRetryOnDisconnect) {
        scheduleSecondaryRecoveryOnReady(client, effectiveResumed);
        return;
    }

    if (interruptedByCoordinator && client.multiInstanceWorker?.isReady) {
        secondaryRecoveryBackoffAttempt++;
        if (secondaryRecoveryBackoffAttempt <= MAX_CONNECTED_RECOVERY_RETRIES) {
            const delayMs = Math.min(
                BASE_RECOVERY_BACKOFF_MS *
                    2 ** (secondaryRecoveryBackoffAttempt - 1),
                MAX_RECOVERY_BACKOFF_MS,
            );
            logger.warn(
                `Secondary recovery interrupted while coordinator is registered; scheduling retry #${secondaryRecoveryBackoffAttempt} in ${delayMs}ms.`,
            );
            scheduleSecondaryRecoveryBackoff(
                client,
                effectiveResumed,
                delayMs,
            );
        } else {
            secondaryRecoveryBackoffAttempt = 0;
            states.attempts = (states.attempts ?? 0) + 1;
            await stateManager.save(states).catch((): void => undefined);
            logger.error(
                'Exhausted connected secondary recovery retries due to repeated coordinator data timeouts.',
            );
        }
    }
}

async function restoreMainSessions(
    client: QuaverClient,
    states: PlayerStatesRecord,
    resumed: boolean,
): Promise<void> {
    for await (const [
        guildId,
        guildData,
    ] of data.guild.instance.iterator()) {
        const discordGuild = client.guilds.cache.get(guildId);
        if (!discordGuild) continue;
        const guild = await QuaverGuild.wrap(discordGuild);
        const snapshot = states[guildId];
        if (snapshot) {
            const restored = await restorePlayer(guild, snapshot, resumed);
            if (restored) continue;
        }
        if (
            get(guildData, 'settings.stay.enabled') &&
            (await guild.features.isFeatureActive('stay'))
        ) {
            const player = client.music.players.create(guild);
            player.queue.channel = guild.channels.cache.get(
                get(guildData, 'settings.stay.text'),
            ) as QuaverChannels;
            player.voice.connect(get(guildData, 'settings.stay.channel'), {
                deafened: true,
            });
        }
    }
}

export default {
    name: 'ready',
    once: false,
    async execute(event?: { took: number; resumed: boolean }): Promise<void> {
        const { client } = await import('#src/main');
        logger.info({ message: 'Ready.', label: 'Lavalink' });
        if (!client.music.ws.session) {
            logger.warn(
                'Waiting 5 seconds before re-triggering ready event for Lavalink WS session...',
            );
            setTimeout((): void => {
                this.execute(event);
            }, 1_000);
            return;
        }

        const isSecondary = Boolean(
            settings.multiInstance?.enabled &&
                settings.multiInstance.role === 'secondary',
        );
        if (isSecondary) {
            await runSecondaryRecovery(client, !!event?.resumed);
            return;
        }

        const stateManager = new PlayerStateManager();
        let states: PlayerStatesRecord = {};
        let shouldAttemptRestore = false;
        if (settings.sessionRecovery?.enabled) {
            states = await stateManager.read();
            if (!stateManager.shouldRestore(states)) {
                await stateManager.delete();
                states = {};
            } else {
                shouldAttemptRestore = true;
            }
        }

        if (shouldAttemptRestore) {
            states.attempts = (states.attempts ?? 0) + 1;
            try {
                await stateManager.save(states);
            } catch (error) {
                logger.error(
                    'Failed updating session recovery attempt counter.',
                    error,
                );
            }
        }
        await restoreMainSessions(client, states, !!event?.resumed);
        await stateManager.delete();
    },
};
