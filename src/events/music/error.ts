import { logger } from '#src/lib/logger';
import { QuaverCluster } from '#src/lib/music';
import { updateHandler } from '#src/lib/state';

export default {
    name: 'error',
    once: false,
    async execute(err: Error): Promise<void> {
        const { client } = await import('#src/main');
        if (
            client.music instanceof QuaverCluster &&
            client.music.hasAvailableOrRecoveringNodes()
        ) {
            logger.error({
                message: `A Lavalink node encountered an error, but other nodes remain available: ${err?.message ?? String(err)}`,
                label: 'Lavalink',
                error: err,
            });
            return;
        }
        logger.error({
            message:
                'An error occurred. Quaver will now shut down to prevent any further issues.',
            label: 'Lavalink',
        });
        return updateHandler.restart('immediate', 'lavalink', err);
    },
};
