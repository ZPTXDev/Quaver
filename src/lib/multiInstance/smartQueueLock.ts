import type { Snowflake } from 'discord.js';

const smartQueueLocks = new Map<Snowflake, Promise<void>>();

/**
 * Serializes per-guild Smart Queue persistence, local player updates, and
 * cross-instance broadcasts across both web dashboard and Discord settings writers.
 */
export async function withGuildSmartQueueLock<T>(
    guildId: Snowflake,
    fn: () => Promise<T>,
): Promise<T> {
    const previous = smartQueueLocks.get(guildId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve): void => {
        release = resolve;
    });
    const tail = previous.then((): Promise<void> => current);
    smartQueueLocks.set(guildId, tail);
    await previous;
    try {
        return await fn();
    } finally {
        release();
        if (smartQueueLocks.get(guildId) === tail) {
            smartQueueLocks.delete(guildId);
        }
    }
}
