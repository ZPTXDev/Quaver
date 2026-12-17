import { getAbsoluteFileURL } from '@zptxdev/zptx-lib';
import { Client, GatewayDispatchEvents } from 'discord.js';
import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'socket.io';
import { MessageOptionsBuilderType } from './ReplyHandler';
import type { EventHandler } from './builders';
import { QuaverGuild } from './guild';
import {
    InteractionHandler,
    type InteractionHandlerMapsFlat,
} from './interactions';
import type {
    MultiInstanceService,
    MultiInstanceWorker,
} from './multiInstance';
import { ConnectionHealthMonitor, QuaverNode, QuaverCluster, RegionAffinity } from './music';
import { logger } from './logger';
import type { UpdateHandler } from './UpdateHandler';
import { settings } from './util';

export class QuaverClient extends Client {
    io?: Server;
    music?: QuaverNode | QuaverCluster;
    interactionHandler: InteractionHandler;
    connectionHealth: ConnectionHealthMonitor;
    updateHandler?: UpdateHandler;
    multiInstanceService?: MultiInstanceService;
    multiInstanceWorker?: MultiInstanceWorker;
    private lastMediaUnstable: boolean = false;

    constructor(
        io: Server | undefined,
        ...args: ConstructorParameters<typeof Client>
    ) {
        super(...args);
        this.io = io;
        this.interactionHandler = new InteractionHandler(this);
        this.connectionHealth = new ConnectionHealthMonitor(this);
        this.setupHealthEventForwarding();
    }

    connectToMusicNode(): void {
        const config = settings.lavalink;

        // Detect configuration type and instantiate appropriate class
        if ('nodes' in config) {
            // Multi-node configuration: use QuaverCluster
            const nodes = config.nodes.map(
                (
                    node,
                ): {
                    info: { host: string; port: number; auth: string; tls: boolean };
                    ws: {
                        reconnecting: { delay: number; tries: number };
                        resuming: { timeout: number };
                    };
                    region: string;
                } => ({
                    info: {
                        host: node.host,
                        port: node.port,
                        auth: node.password,
                        tls: !!node.secure,
                    },
                    ws: {
                        reconnecting: {
                            delay: node.reconnect?.delay ?? 3000,
                            tries: node.reconnect?.tries ?? 5,
                        },
                        resuming: {
                            timeout: 60,
                        },
                    },
                    region: node.region,
                }),
            );

            // Create RegionAffinity for ping-based node selection
            const __dirname = dirname(fileURLToPath(import.meta.url));
            const databaseUri = settings.database
                ? `${settings.database.protocol}://${resolve(
                    __dirname,
                    '..',
                    '..',
                    settings.database.path,
                ).replace(/\\/g, '/')}`
                : `sqlite://${resolve(__dirname, '..', '..', 'database.sqlite').replace(/\\/g, '/')}`;
            const regionAffinity = new RegionAffinity(databaseUri);

            // Update ConnectionHealthMonitor with RegionAffinity
            this.connectionHealth.setRegionAffinity(regionAffinity);

            this.music = new QuaverCluster(
                {
                    nodes,
                    discord: {
                        sendGatewayCommand: (id, payload): void =>
                            this.guilds.cache.get(id)?.shard?.send(payload),
                    },
                },
                this,
                regionAffinity,
            );
        } else {
            // Single-node configuration: use QuaverNode
            this.music = new QuaverNode(
                {
                    info: {
                        host: config.host,
                        port: config.port,
                        auth: config.password,
                        tls: !!config.secure,
                    },
                    ws: {
                        reconnecting: {
                            delay: config.reconnect?.delay ?? 3000,
                            tries: config.reconnect?.tries ?? 5,
                        },
                        resuming: {
                            timeout: 60,
                        },
                    },
                    discord: {
                        sendGatewayCommand: (id, payload): void =>
                            this.guilds.cache.get(id)?.shard?.send(payload),
                    },
                },
                this,
            );
        }

        // Setup voice update handlers (work with both Node and Cluster)
        this.ws.on(
            GatewayDispatchEvents.VoiceServerUpdate,
            async (payload): Promise<boolean> => {
                // Skip voice updates during shutdown to prevent encoding errors
                if (this.updateHandler?.restartInProgress) {
                    return false;
                }
                try {
                    // Capture media server endpoint for health monitoring
                    // Get the node ID from the player manager
                    const nodeId = this.music!.players.getNodeIdForGuild(payload.guild_id);
                    this.connectionHealth.updateMediaEndpoint(payload.endpoint ?? null, nodeId);
                    return await this.music!.players.handleVoiceUpdate(payload);
                } catch (error) {
                    logger.warn({
                        message: `Failed to handle VoiceServerUpdate for guild ${payload.guild_id}: ${error instanceof Error ? error.message : String(error)}`,
                        label: 'Lavalink',
                    });
                    return false;
                }
            },
        );
        this.ws.on(
            GatewayDispatchEvents.VoiceStateUpdate,
            async (payload): Promise<boolean> => {
                // Skip voice updates during shutdown to prevent encoding errors
                if (this.updateHandler?.restartInProgress) {
                    return false;
                }
                try {
                    return await this.music!.players.handleVoiceUpdate(payload);
                } catch (error) {
                    logger.warn({
                        message: `Failed to handle VoiceStateUpdate for guild ${payload.guild_id}: ${error instanceof Error ? error.message : String(error)}`,
                        label: 'Lavalink',
                    });
                    return false;
                }
            },
        );
    }

    loadHandlers(
        url: string,
        path: string[],
        type: keyof InteractionHandlerMapsFlat,
    ): Promise<void> {
        return this.interactionHandler.loadHandlers(url, path, type);
    }

    async loadEvents(url: string, path: string[]): Promise<void> {
        const files = readdirSync(getAbsoluteFileURL(url, path)).filter(
            (file): boolean => file.endsWith('.mjs'),
        );
        for await (const file of files) {
            const name = file.slice(0, -4);
            const { default: Handler }: { default: EventHandler<never> } =
                await import(
                    getAbsoluteFileURL(url, [...path, file]).toString()
                );
            if (Handler.once) {
                this.once(name, (...args): void | Promise<void> =>
                    Handler.execute.call(Handler, ...args),
                );
                continue;
            }
            this.on(name, (...args): void | Promise<void> =>
                Handler.execute.call(Handler, ...args),
            );
        }
        // inject interactionCreate event to interactionHandler
        this.on('interactionCreate', (interaction): void => {
            void Promise.resolve(
                this.interactionHandler
                    .getEventHandler()
                    .execute.call(this.interactionHandler, interaction),
            ).catch((error: unknown): void => {
                if (error instanceof Error) {
                    logger.error(`${error.message}\n${error.stack}`);
                }
            });
        });
    }

    private setupHealthEventForwarding(): void {
        // Forward gateway health updates to all guilds with active sessions
        this.on('gatewayHealthUpdate', (data): void => {
            if (!this.io || this.io.engine.clientsCount === 0) return;
            this.guilds.cache.forEach((guild): void => {
                const hasActiveWebSession =
                    (this.io?.sockets.adapter.rooms.get(guild.id)?.size ?? 0) >
                    0;
                if (!hasActiveWebSession) return;
                QuaverGuild.wrap(guild)
                    .then((g): void => {
                        g.sendWebUpdate('gatewayHealthUpdate', data);
                    })
                    .catch((err): void => {
                        // Log at debug level for troubleshooting
                        logger.debug({ message: 'Failed to wrap guild for gateway health update', label: 'QuaverClient', guildId: guild.id, error: err });
                    });
            });
        });

        // Forward media health updates and send notifications when unstable
        this.on('mediaHealthUpdate', (data): void => {
            // Detect transition from stable to unstable
            const transitionedToUnstable =
                !this.lastMediaUnstable && data.unstable;
            this.lastMediaUnstable = data.unstable;

            // Send notification to guilds with active players when transitioning to unstable
            if (transitionedToUnstable && data.endpoint) {
                this.guilds.cache.forEach((guild): void => {
                    QuaverGuild.wrap(guild)
                        .then(async (g): Promise<void> => {
                            // Forward to dashboard if active
                            const hasActiveWebSession =
                                (this.io?.sockets.adapter.rooms.get(guild.id)
                                    ?.size ?? 0) > 0;
                            if (hasActiveWebSession) {
                                g.sendWebUpdate('mediaHealthUpdate', data);
                            }

                            // Check if guild has an active player
                            const player = await this.music?.players.fetch(
                                guild.id,
                            );
                            if (
                                player?.voice.connected &&
                                player.queue.channel
                            ) {
                                // Send warning message to the player's bound text channel
                                await player.sendMessage(
                                    g.locale(
                                        'MUSIC.PLAYER.CONNECTION_UNSTABLE',
                                    ),
                                    {
                                        type: MessageOptionsBuilderType.Warning,
                                    },
                                );
                            }
                        })
                        .catch((err): void => {
                            // Log at debug level for troubleshooting
                            logger.debug({ message: 'Failed to wrap guild for media health update (unstable transition)', label: 'QuaverClient', guildId: guild.id, error: err });
                        });
                });
            } else {
                if (!this.io || this.io.engine.clientsCount === 0) return;
                // Just forward to dashboard if not transitioning to unstable and active
                this.guilds.cache.forEach((guild): void => {
                    const hasActiveWebSession =
                        (this.io?.sockets.adapter.rooms.get(guild.id)?.size ??
                            0) > 0;
                    if (!hasActiveWebSession) return;
                    QuaverGuild.wrap(guild)
                        .then((g): void => {
                            g.sendWebUpdate('mediaHealthUpdate', data);
                        })
                        .catch((err): void => {
                            // Log at debug level for troubleshooting
                            logger.debug({ message: 'Failed to wrap guild for media health update', label: 'QuaverClient', guildId: guild.id, error: err });
                        });
                });
            }
        });
    }

    async destroy(): Promise<void> {
        this.multiInstanceService?.destroy();
        this.multiInstanceWorker?.disconnect();
        this.connectionHealth.destroy();
        await super.destroy();
    }
}
