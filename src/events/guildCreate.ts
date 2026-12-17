import type { QuaverClient } from '#src/lib';
import { EventHandler } from '#src/lib/builders';
import { logger } from '#src/lib/logger';
import type { Guild } from 'discord.js';

export default new EventHandler()
    .setEvent('guildCreate')
    .setExecute(function (guild: Guild & { client: QuaverClient }): void {
        logger.info({
            message: `[G ${guild.id}] Joined guild ${guild.name}`,
            label: 'Discord',
        });
        guild.client.multiInstanceWorker?.reportGuildChange(guild.id, true);
    });
