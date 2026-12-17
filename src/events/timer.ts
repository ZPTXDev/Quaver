import { EventHandler } from '#src/lib/builders';
import { QuaverGuild } from '#src/lib/guild';
import { logger } from '#src/lib/logger';

// no setEvent call as this event isn't emitted by discord.js
export default new EventHandler().setExecute(async function (): Promise<void> {
    const { client } = await import('#src/main');
    if (!client.music?.players) return;
    const worker = client.multiInstanceWorker;
    if (worker && !worker.isReady) return;
    for (const player of client.music.players.cache.values()) {
        if (!player.queue?.current) continue;
        try {
            const user = player.client.users.cache.get(
                player.queue.current.requesterId,
            );
            player.queue.current.requesterTag = user?.tag;
            player.queue.current.requesterAvatar = user?.avatar;
            const payload = {
                elapsed: player.position ?? 0,
                duration: player.queue.current.info.length,
                track: player.queue.current,
                skip: player.memory.skip,
                nothingPlaying:
                    !player.queue.current || (!player.playing && !player.paused),
            };
            if (worker) {
                worker.forwardWebUpdate(player.guild.id, 'intervalTrackUpdate', [
                    payload,
                ]);
                continue;
            }
            const guild = await QuaverGuild.wrap(player.guild);
            guild.sendWebUpdate('intervalTrackUpdate', payload);
        } catch (error) {
            logger.debug({
                message: `Skipped timer web update for guild ${player.guild.id}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'Timer',
            });
        }
    }
});
