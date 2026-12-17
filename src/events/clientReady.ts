import {
    PremiumSweepService,
    type QuaverClient,
    UpdateHandler,
} from '#src/lib';
import { EventHandler } from '#src/lib/builders';
import { logger } from '#src/lib/logger';
import { PlayerStateManager } from '#src/lib/music';
import { setUpdateHandler, startup } from '#src/lib/state';
import { settings, version } from '#src/lib/util';
import { ActivityType, type PresenceStatusData } from 'discord.js';

type QuaverActivityType =
    | ActivityType.Playing
    | ActivityType.Streaming
    | ActivityType.Listening
    | ActivityType.Watching
    | ActivityType.Competing;

const ACTIVITY_TYPE_MAP: Record<string, QuaverActivityType> = {
    streaming: ActivityType.Streaming,
    listening: ActivityType.Listening,
    watching: ActivityType.Watching,
    competing: ActivityType.Competing,
};

const VALID_PRESENCES = new Set<string>([
    'online',
    'idle',
    'dnd',
    'invisible',
]);

function resolveActivityType(name: string): QuaverActivityType {
    return ACTIVITY_TYPE_MAP[name.toLowerCase()] ?? ActivityType.Playing;
}

function resolvePresenceStatus(name: string): PresenceStatusData {
    const normalized = name.toLowerCase();
    return VALID_PRESENCES.has(normalized)
        ? (normalized as PresenceStatusData)
        : 'online';
}

function logStartupWarnings(): void {
    if (
        version.version.includes('-next') ||
        version.version.includes('-staging')
    ) {
        logger.warn(
            `You are running ${version.version.includes('-next') ? 'an experimental' : 'a pre-release'} version of Quaver. Please report bugs using the link above, and note that features may change or be removed entirely prior to release.`,
        );
    }
    if (!version.official) {
        logger.warn(
            'You are not running an official build of Quaver. For support, please switch to an official version from https://github.com/ZPTXDev/Quaver/releases.',
        );
    }
    if (settings.developerMode) {
        logger.warn(
            'Developer mode is enabled. This should not be enabled unless you know what you are doing.',
        );
        logger.warn(
            'If someone is requesting information obtained through developer mode, they are likely trying to steal your credentials.',
        );
        logger.warn(
            'We are not responsible for damages caused by negligent use of developer mode.',
        );
    }
}

export default new EventHandler()
    .setOnce(true)
    .setEvent('clientReady')
    .setExecute(async function (client): Promise<void> {
        startup.started = true;
        logger.info({
            message: `Connected. Logged in as ${client.user.tag}.`,
            label: 'Discord',
        });
        logger.info(
            `Running version ${version.version}${version.buildTime ? ` (${new Date(version.buildTime).toLocaleString()})` : ''}, started in ${Date.now() - startup.startTime}ms. For help, see https://github.com/ZPTXDev/Quaver/issues.`,
        );
        logStartupWarnings();

        const quaverClient = client as QuaverClient;
        const handler = new UpdateHandler(quaverClient);
        setUpdateHandler(handler);
        quaverClient.updateHandler = handler;

        client.user.setPresence({
            status: resolvePresenceStatus(settings.status.presence),
            activities: [
                {
                    name: `${settings.status.name}${
                        settings.status.showVersion
                            ? ` | ${version.version}`
                            : ''
                    }`,
                    type: resolveActivityType(settings.status.activityType),
                    url:
                        settings.status.url === ''
                            ? undefined
                            : settings.status.url,
                },
            ],
        });

        if (settings.sessionRecovery?.enabled) {
            const stateManager = new PlayerStateManager();
            const states = await stateManager.read();
            if (
                states.lavalinkSessionId &&
                stateManager.shouldRestore(states)
            ) {
                quaverClient.music.ws.session =
                    quaverClient.music.ws.api.session(states.lavalinkSessionId);
                logger.info({
                    message: `Attempting to resume Lavalink session: ${states.lavalinkSessionId}`,
                    label: 'Lavalink',
                });
            }
        }

        quaverClient.music.connect({ userId: client.user.id });
        const isSecondary = Boolean(
            settings.multiInstance?.enabled &&
                settings.multiInstance.role === 'secondary',
        );
        if (isSecondary) {
            quaverClient.multiInstanceWorker?.connect();
        } else {
            await client.application.commands.fetch();
        }

        startup.sweepService = new PremiumSweepService();
        startup.sweepService.start();
    });
