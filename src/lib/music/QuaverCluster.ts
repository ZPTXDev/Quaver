import type { QuaverClient } from '#src/lib';
import {
    LavalinkWSClientState,
    type NodeOptions,
    type RESTGetAPINodeInfoResult,
    type RESTPatchAPIPlayerJSONBody,
    TypedEventEmitter,
} from './lavalink';
import { QuaverNode, type QuaverNodeEvents } from './QuaverNode';
import { ClusterPlayerManager } from './ClusterPlayerManager';
import { Penalties } from './Penalties';
import type { QuaverPlayer } from './QuaverPlayer';
import type { RegionAffinity } from './RegionAffinity';
import { MessageOptionsBuilderType } from '../ReplyHandler';
import { settings } from '../util';
import { logger } from '../logger';
import { QuaverGuild } from '../guild';

export interface QuaverClusterNodeOptions {
    info: NodeOptions['info'];
    ws?: NodeOptions['ws'];
    rest?: NodeOptions['rest'];
    region: string;
}

export interface QuaverClusterOptions {
    nodes: QuaverClusterNodeOptions[];
    discord: NodeOptions['discord'];
}

/**
 * QuaverCluster manages multiple QuaverNode instances for multi-region Lavalink connectivity.
 * Provides region-aware node selection with automatic fallback to available nodes.
 */
export class QuaverCluster extends TypedEventEmitter<QuaverNodeEvents> {
    readonly client: QuaverClient;
    readonly nodes: Map<string, QuaverNode>;
    readonly regionMap: Map<string, string[]>;
    readonly players: ClusterPlayerManager;
    private regionAffinity: RegionAffinity | null;
    private pruneInterval?: ReturnType<typeof setInterval>;
    private affinityCache: Map<string, { nodeId: string; regionPrefix: string; avgPing: number; lastUpdated: number }> = new Map();
    private hasEmittedReady = false;
    private disconnecting = false;
    private migratingNodes: Set<string> = new Set();

    constructor(options: QuaverClusterOptions, client: QuaverClient, regionAffinity: RegionAffinity | null = null) {
        super();
        this.client = client;
        this.nodes = new Map();
        this.regionMap = new Map();
        this.regionAffinity = regionAffinity;

        // Create QuaverNode instances for each configured node
        options.nodes.forEach((nodeConfig): void => {
            // Use host:port as node ID for stability and uniqueness
            const nodeId = `${nodeConfig.info.host}:${nodeConfig.info.port}`;
            const node = new QuaverNode(
                {
                    info: nodeConfig.info,
                    discord: options.discord,
                    ws: nodeConfig.ws,
                    rest: nodeConfig.rest,
                },
                client,
            );

            this.nodes.set(nodeId, node);

            // Forward player exception/stuck events from individual nodes to the cluster
            node.on('trackStuck', (player, data): void => {
                this.emit('trackStuck', player, data);
            });
            node.on('trackException', (player, data): void => {
                this.emit('trackException', player, data);
            });
            node.onSessionNotFound = (
                player,
                deadSessionId,
            ): Promise<boolean> =>
                this.handlePlayerSessionNotFound(
                    nodeId,
                    node,
                    player as QuaverPlayer<QuaverNode>,
                    deadSessionId,
                );

            // Handle WebSocket connection errors to prevent crashes
            // These are connection-level errors (ECONNREFUSED, etc), not player errors
            node.ws.on('error', (error: Error): void => {
                logger.error({
                    message: `WebSocket error for node ${nodeId}: ${error.message}`,
                    label: 'Lavalink',
                    error,
                });
            });

            node.ws.on('ready', (event): void => {
                logger.info({
                    message: `Node ${nodeId} ready (resumed: ${event.resumed}, took: ${event.took}ms)`,
                    label: 'Lavalink',
                });

                if (!this.hasEmittedReady) {
                    this.hasEmittedReady = true;
                    this.emit('ready', event);
                } else if (!event.resumed && node.players.cache.size > 0) {
                    void this.recoverPlayersOnNode(nodeId, node);
                }

                void this.migrateOrphanedPlayers();
            });

            node.ws.on('disconnected', (event): void => {
                logger.warn({
                    message: `Node ${nodeId} disconnected (code: ${event.code}, reconnecting: ${event.reconnecting})`,
                    label: 'Lavalink',
                });

                if (
                    this.disconnecting ||
                    this.client.updateHandler?.restartInProgress ||
                    node.ws.state === LavalinkWSClientState.Disconnecting
                ) {
                    return;
                }

                // If not reconnecting or resuming, migrate active players to another node
                if (!event.reconnecting) {
                    if (this.hasAvailableOrRecoveringNodes(nodeId)) {
                        void this.migratePlayersFromNode(nodeId, node);
                    } else {
                        logger.error({
                            message: `All Lavalink nodes are unavailable (last disconnected: ${nodeId}, code: ${event.code})`,
                            label: 'Lavalink',
                        });
                        this.emit(
                            'error',
                            new Error(
                                `All Lavalink nodes are unavailable (last disconnected: ${nodeId}, code: ${event.code})`,
                            ),
                        );
                    }
                }
            });

            node.ws.on('connected', (event): void => {
                logger.info({
                    message: `Node ${nodeId} connected (reconnected: ${event.reconnected}, took: ${event.took}ms)`,
                    label: 'Lavalink',
                });
            });

            // Build region mapping: region -> [nodeId1, nodeId2, ...]
            const nodeIds = this.regionMap.get(nodeConfig.region) || [];
            nodeIds.push(nodeId);
            this.regionMap.set(nodeConfig.region, nodeIds);
        });

        // Create cluster player manager that routes operations across nodes
        this.players = new ClusterPlayerManager(this);

        // Validate and warn about duplicate regions
        for (const [region, nodeIds] of this.regionMap.entries()) {
            if (nodeIds.length > 1) {
                logger.warn(`Multiple nodes (${nodeIds.join(', ')}) configured for region '${region}'. Load balancing will distribute players across these nodes.`);
            }
        }

        // Set up periodic pruning and cache refresh for affinity data if enabled
        if (this.regionAffinity && settings.regionAffinity?.enabled) {
            const staleAfterMs = settings.regionAffinity.staleAfterMs ?? 300000;
            const refreshSeconds = settings.regionAffinity.refreshSeconds ?? 30;
            
            // Initial cache refresh
            void this.refreshAffinityCache();

            this.pruneInterval = setInterval((): void => {
                // Run operations sequentially to avoid race conditions
                void (async (): Promise<void> => {
                    try {
                        // Prune stale entries first
                        await this.regionAffinity?.pruneStaleEntries(staleAfterMs);
                        // Then refresh cache
                        await this.refreshAffinityCache();
                    } catch (err) {
                        logger.error({ message: 'Failed to refresh affinity data', label: 'QuaverCluster', error: err });
                    }
                })();
            }, refreshSeconds * 1000);

            logger.info('Region affinity pruning and caching scheduled');
        }
    }

    private getNodeId(targetNode: QuaverNode): string | undefined {
        for (const [nodeId, node] of this.nodes.entries()) {
            if (node === targetNode) {
                return nodeId;
            }
        }
        return undefined;
    }

    hasAvailableOrRecoveringNodes(excludeNodeId?: string): boolean {
        for (const [nodeId, node] of this.nodes.entries()) {
            if (nodeId === excludeNodeId) continue;
            if (this.isNodeReady(node)) return true;
            const state = node.ws?.state;
            if (
                state === LavalinkWSClientState.Connecting ||
                state === LavalinkWSClientState.Handshaking ||
                state === LavalinkWSClientState.Reconnecting
            ) {
                return true;
            }
        }
        return false;
    }

    async fetchNodeInfo(): Promise<RESTGetAPINodeInfoResult> {
        let lastError: unknown;
        for (const [nodeId, node] of this.nodes.entries()) {
            try {
                return await node.api.info();
            } catch (error) {
                lastError = error;
                logger.warn({
                    message: `Failed to fetch node info from ${nodeId}: ${error instanceof Error ? error.message : String(error)}`,
                    label: 'Lavalink',
                });
            }
        }
        throw lastError instanceof Error
            ? lastError
            : new Error('Failed to fetch Lavalink node info from all nodes');
    }

    private async transferPlayerToNode(
        player: QuaverPlayer<QuaverNode>,
        sourceNodeId: string,
        sourceNode: QuaverNode,
        targetNodeId: string,
        targetNode: QuaverNode,
        notifyGuild: boolean,
    ): Promise<boolean> {
        const guildId = player.guild.id;
        const guild = player.guild ?? this.client.guilds.cache.get(guildId);
        if (!guild) {
            logger.warn({
                message: `Cannot migrate player for guild ${guildId}: guild not found`,
                label: 'Lavalink',
            });
            return false;
        }

        const targetSession = targetNode.ws.session;
        if (!targetSession || !this.isNodeReady(targetNode)) {
            return false;
        }

        const voiceUpdate = player.voice.voiceUpdate;
        const voiceChannelId =
            player.voice.channelId ??
            player.voice.server?.channelId ??
            guild.members.me?.voice?.channelId ??
            null;
        const voiceToken =
            voiceUpdate?.event?.token ?? player.voice.server?.token;
        const voiceEndpoint =
            voiceUpdate?.event?.endpoint ?? player.voice.server?.endpoint;
        const voiceSessionId =
            voiceUpdate?.sessionId ?? player.voice.server?.sessionId;
        const hasVoiceCredentials = !!(
            voiceToken &&
            voiceEndpoint &&
            voiceSessionId
        );

        if (!voiceChannelId && !hasVoiceCredentials) {
            logger.warn({
                message: `Cannot migrate player for guild ${guildId}: no voice state available`,
                label: 'Lavalink',
            });
            sourceNode.players.cache.delete(guildId);
            this.players.deleteNodeForGuild(guildId);
            return false;
        }

        const currentTrack =
            player.track ??
            (player.playing || player.paused ? player.queue.current : null);
        const isStream =
            currentTrack?.info?.isStream ??
            player.queue.current?.info?.isStream ??
            false;
        const savedPosition =
            !isStream && player.position > 0 ? Math.floor(player.position) : 0;
        const savedPaused = player.paused;
        const savedVolume = player.volume;
        const savedFilters =
            player.filters && Object.keys(player.filters).length > 0
                ? player.filters
                : undefined;

        const oldNode = player.node;
        const oldApi = player.api;
        const newApi = targetSession.player(guildId);

        player.node = targetNode;
        player.api = newApi;
        if (sourceNode !== targetNode) {
            sourceNode.players.cache.delete(guildId);
            targetNode.players.cache.set(guildId, player);
        }
        this.players.setNodeForGuild(guildId, targetNodeId);

        const updateBody: RESTPatchAPIPlayerJSONBody = {
            volume: savedVolume,
            paused: savedPaused,
            ...(savedFilters ? { filters: savedFilters } : {}),
            ...(hasVoiceCredentials
                ? {
                      voice: {
                          token: voiceToken,
                          endpoint: voiceEndpoint,
                          sessionId: voiceSessionId,
                          channelId: voiceChannelId,
                      },
                  }
                : {}),
            ...(currentTrack?.encoded
                ? {
                      track: currentTrack.userData
                          ? {
                                encoded: currentTrack.encoded,
                                userData: currentTrack.userData,
                            }
                          : {
                                encoded: currentTrack.encoded,
                            },
                      ...(savedPosition > 0 ? { position: savedPosition } : {}),
                  }
                : {}),
        };
        if (currentTrack?.encoded) {
            player.queue.suppressNextTrackStart = true;
        }

        try {
            await player.update(updateBody);
        } catch (error) {
            player.queue.suppressNextTrackStart = false;
            player.node = oldNode;
            if (
                sourceNode !== targetNode ||
                oldApi.session?.id === targetSession.id
            ) {
                player.api = oldApi;
            }
            if (sourceNode !== targetNode) {
                targetNode.players.cache.delete(guildId);
                sourceNode.players.cache.set(guildId, player);
            }
            this.players.setNodeForGuild(guildId, sourceNodeId);
            logger.error({
                message: `Failed to transfer player for guild ${guildId} from ${sourceNodeId} to ${targetNodeId}`,
                label: 'Lavalink',
                error,
            });
            return false;
        }

        if (!hasVoiceCredentials && voiceChannelId) {
            player.voice.connect(voiceChannelId, { deafened: true });
        }

        if (notifyGuild) {
            try {
                const wrappedGuild = await QuaverGuild.wrap(guild);
                await player.sendMessage(
                    wrappedGuild.locale('MUSIC.NODE_MIGRATION'),
                    { type: MessageOptionsBuilderType.Warning },
                );
            } catch (error) {
                logger.warn({
                    message: `Failed to send migration notice for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
                    label: 'Lavalink',
                });
            }
        }

        logger.info({
            message: `Successfully transferred player for guild ${guildId} from ${sourceNodeId} to ${targetNodeId}`,
            label: 'Lavalink',
        });
        return true;
    }

    private getMigrationCandidates(
        guild: QuaverPlayer<QuaverNode>['guild'],
        failedNodeId: string,
        failedNode: QuaverNode,
    ): Array<{ nodeId: string; node: QuaverNode }> {
        const voiceChannel = guild.members.me?.voice?.channel;
        const region = voiceChannel?.rtcRegion ?? null;
        const regionPrefix = region
            ? null
            : this.players.getRegionPrefixForGuild(guild.id);
        const preferredNode = this.getNodeForRegion(
            region,
            regionPrefix,
            failedNodeId,
        );

        const candidates: Array<{ nodeId: string; node: QuaverNode }> = [];
        const seenIds = new Set<string>([failedNodeId]);

        if (
            preferredNode &&
            preferredNode !== failedNode &&
            this.isNodeReady(preferredNode)
        ) {
            const preferredId = this.getNodeId(preferredNode);
            if (preferredId && !seenIds.has(preferredId)) {
                seenIds.add(preferredId);
                candidates.push({
                    nodeId: preferredId,
                    node: preferredNode,
                });
            }
        }

        const remainingReady: Array<{
            nodeId: string;
            node: QuaverNode;
            penalty: number;
        }> = [];
        for (const [id, node] of this.nodes.entries()) {
            if (seenIds.has(id) || !this.isNodeReady(node)) continue;
            remainingReady.push({
                nodeId: id,
                node,
                penalty: Penalties.calculate(node),
            });
        }
        remainingReady.sort((a, b): number => a.penalty - b.penalty);
        for (const entry of remainingReady) {
            candidates.push({ nodeId: entry.nodeId, node: entry.node });
        }

        return candidates;
    }

    private async handlePlayerSessionNotFound(
        failedNodeId: string,
        failedNode: QuaverNode,
        player: QuaverPlayer<QuaverNode>,
        deadSessionId: string,
    ): Promise<boolean> {
        logger.warn({
            message: `Session '${deadSessionId}' not found on node ${failedNodeId} for guild ${player.id}; invalidating session and attempting failover`,
            label: 'Lavalink',
        });
        failedNode.ws.invalidateSession(deadSessionId);

        if (this.nodes.size <= 1) {
            return false;
        }

        const guild = player.guild ?? this.client.guilds.cache.get(player.id);
        if (!guild) {
            return false;
        }

        const candidates = this.getMigrationCandidates(
            guild,
            failedNodeId,
            failedNode,
        );
        const shouldNotify = Boolean(player.playing || player.paused);
        for (const candidate of candidates) {
            const ok = await this.transferPlayerToNode(
                player,
                failedNodeId,
                failedNode,
                candidate.nodeId,
                candidate.node,
                shouldNotify,
            );
            if (ok) {
                return true;
            }
        }
        return false;
    }

    /**
     * Migrate active players from a failed node to other available nodes
     */
    private async migratePlayersFromNode(failedNodeId: string, failedNode: QuaverNode): Promise<void> {
        if (this.migratingNodes.has(failedNodeId)) return;
        this.migratingNodes.add(failedNodeId);

        try {
            const activePlayers = Array.from(failedNode.players.cache.values());
            if (activePlayers.length === 0) return;

            logger.info({
                message: `Migrating ${activePlayers.length} player(s) from failed node ${failedNodeId}`,
                label: 'Lavalink',
            });

            for (const player of activePlayers) {
                try {
                    if (this.nodes.size <= 1) {
                        logger.warn({
                            message: `Cannot migrate player for guild ${player.guild?.id ?? player.id}: no other nodes available`,
                            label: 'Lavalink',
                        });
                        continue;
                    }

                    const guild = player.guild ?? this.client.guilds.cache.get(player.id);
                    if (!guild) {
                        logger.warn({
                            message: `Cannot migrate player for guild ${player.id}: guild not found`,
                            label: 'Lavalink',
                        });
                        continue;
                    }

                    const candidates = this.getMigrationCandidates(
                        guild,
                        failedNodeId,
                        failedNode,
                    );

                    if (candidates.length === 0) {
                        logger.warn({
                            message: `Cannot migrate player for guild ${guild.id}: no suitable node available`,
                            label: 'Lavalink',
                        });
                        continue;
                    }

                    let migrated = false;
                    for (const candidate of candidates) {
                        const ok = await this.transferPlayerToNode(
                            player,
                            failedNodeId,
                            failedNode,
                            candidate.nodeId,
                            candidate.node,
                            true,
                        );
                        if (ok) {
                            migrated = true;
                            break;
                        }
                    }

                    if (!migrated) {
                        logger.error({
                            message: `Failed to migrate player for guild ${guild.id} from ${failedNodeId} to any healthy node`,
                            label: 'Lavalink',
                        });
                    }
                } catch (error) {
                    logger.error({
                        message: `Failed to migrate player for guild ${player.guild?.id ?? player.id}`,
                        label: 'Lavalink',
                        error,
                    });
                }
            }
        } finally {
            this.migratingNodes.delete(failedNodeId);
        }
    }

    private async recoverPlayersOnNode(nodeId: string, node: QuaverNode): Promise<void> {
        if (this.migratingNodes.has(nodeId)) return;
        this.migratingNodes.add(nodeId);

        try {
            const activePlayers = Array.from(node.players.cache.values());
            if (activePlayers.length === 0) return;

            logger.info({
                message: `Re-syncing ${activePlayers.length} player(s) on node ${nodeId} after non-resumed reconnect`,
                label: 'Lavalink',
            });

            for (const player of activePlayers) {
                try {
                    const ok = await this.transferPlayerToNode(
                        player,
                        nodeId,
                        node,
                        nodeId,
                        node,
                        false,
                    );
                    if (!ok) {
                        logger.warn({
                            message: `Failed to re-sync player for guild ${player.guild?.id ?? player.id} on ${nodeId}`,
                            label: 'Lavalink',
                        });
                    }
                } catch (error) {
                    logger.error({
                        message: `Error re-syncing player for guild ${player.guild?.id ?? player.id} on ${nodeId}`,
                        label: 'Lavalink',
                        error,
                    });
                }
            }
        } finally {
            this.migratingNodes.delete(nodeId);
        }
    }

    private async migrateOrphanedPlayers(): Promise<void> {
        for (const [nodeId, node] of this.nodes.entries()) {
            if (
                node.ws?.state === LavalinkWSClientState.Idle &&
                !node.ws.active &&
                node.players.cache.size > 0
            ) {
                await this.migratePlayersFromNode(nodeId, node);
            }
        }
    }

    /**
     * Refreshes the in-memory cache of affinity data for synchronous access.
     */
    private async refreshAffinityCache(): Promise<void> {
        if (!this.regionAffinity) return;

        try {
            const staleAfterMs = settings.regionAffinity?.staleAfterMs ?? 300000;
            const allNodes = await this.regionAffinity.getAllNodes(staleAfterMs);
            
            // Build new cache (don't clear in-place to avoid race conditions)
            const newCache = new Map<string, { nodeId: string; regionPrefix: string; avgPing: number; lastUpdated: number }>();
            
            // Populate new cache with compound keys: nodeId:regionPrefix
            for (const { nodeId, regionPrefix, data } of allNodes) {
                const key = `${nodeId}:${regionPrefix}`;
                newCache.set(key, {
                    nodeId,
                    regionPrefix,
                    avgPing: data.avgPing,
                    lastUpdated: data.lastUpdated,
                });
            }
            
            // Atomically replace the cache reference
            this.affinityCache = newCache;
            
            logger.debug(`Affinity cache refreshed with ${allNodes.length} entries`);
        } catch (error) {
            logger.warn({ message: 'Failed to refresh affinity cache', label: 'QuaverCluster', error });
        }
    }

    /**
     * Gets the best node for a given Discord voice region using affinity-based or penalty-based selection.
     * Priority:
     * 1. Affinity-based selection (if enabled and data available)
     * 2. Region-based penalty selection
     * 3. Global penalty-based load balancing
     *
     * @param region - The Discord rtcRegion (e.g., "singapore")
     * @param regionPrefix - The Discord media endpoint region prefix (e.g., "c-sin"), used for affinity when rtcRegion is null
     */
    getNodeForRegion(
        region?: string | null,
        regionPrefix?: string | null,
        excludeNodeId?: string,
    ): QuaverNode | undefined {
        // Try affinity-based selection first if enabled and region is specified
        if (region && this.regionAffinity && settings.regionAffinity?.enabled) {
            const affinityNode = this.selectNodeByAffinity(region, excludeNodeId);
            if (affinityNode) {
                return affinityNode;
            }
        }

        // If no rtcRegion but we have a region prefix from historical data, use affinity-based selection
        if (!region && regionPrefix && this.regionAffinity && settings.regionAffinity?.enabled) {
            const affinityNode = this.selectNodeByRegionPrefix(regionPrefix, excludeNodeId);
            if (affinityNode) {
                return affinityNode;
            }
        }

        // If no region specified, use penalty-based load balancing across all nodes
        if (!region) {
            return this.getNextAvailableNode(excludeNodeId);
        }

        // Find nodes that serve this region
        const nodeIds = this.regionMap.get(region);
        if (nodeIds && nodeIds.length > 0) {
            // Collect all ready nodes for this region
            const readyNodes: QuaverNode[] = [];
            for (const nodeId of nodeIds) {
                if (nodeId === excludeNodeId) continue;
                const node = this.nodes.get(nodeId);
                if (node && this.isNodeReady(node)) {
                    readyNodes.push(node);
                }
            }

            // Use penalty-based selection to find the best node
            if (readyNodes.length > 0) {
                return Penalties.findBestNode(readyNodes);
            }
        }

        // Fallback to any available node
        return this.getNextAvailableNode(excludeNodeId);
    }

    /**
     * Selects a node based on region affinity data (ping measurements) using cached data.
     * Only considers nodes that serve the specified target region.
     * Uses epsilon-greedy exploration to try nodes without affinity data.
     * @param targetRegion - The Lavalink configured region to filter nodes by (e.g., "singapore")
     * @param excludeNodeId - Optional node ID to exclude from selection
     * @returns The best node for the target region, or null if no affinity data available
     */
    private selectNodeByAffinity(
        targetRegion: string | null,
        excludeNodeId?: string,
    ): QuaverNode | null {
        if (!this.regionAffinity || !targetRegion) return null;

        const targetNodeIds = this.regionMap.get(targetRegion);
        if (!targetNodeIds || targetNodeIds.length === 0) return null;

        const nodeAffinityMap = this.buildNodeAffinityMap(targetNodeIds, excludeNodeId);
        const unexploredNodes = this.findUnexploredNodes(
            targetNodeIds,
            nodeAffinityMap,
            excludeNodeId,
        );

        // Epsilon-greedy: explore nodes without data with probability explorationRate
        const explorationRate = settings.regionAffinity?.explorationRate ?? 0.15;
        if (unexploredNodes.length > 0 && Math.random() < explorationRate) {
            logger.debug(`Exploring unexplored node for region ${targetRegion} (exploration rate: ${explorationRate})`);
            return this.selectRandomNode(unexploredNodes);
        }

        // No affinity data at all and no unexplored nodes - use penalty-based selection
        if (nodeAffinityMap.size === 0 && unexploredNodes.length === 0) return null;

        // If we have no affinity data but have unexplored nodes, pick one to start building data
        if (nodeAffinityMap.size === 0) {
            logger.debug(`No affinity data for region ${targetRegion}, selecting unexplored node to build data`);
            return this.selectRandomNode(unexploredNodes);
        }

        // Use existing affinity data for exploitation
        const candidateNodes = this.collectCandidateNodes(nodeAffinityMap);
        const selectedNodes = this.selectNodesWithinThreshold(candidateNodes);

        return this.selectBestNodeFromCandidates(selectedNodes);
    }

    /**
     * Selects a node based on region prefix from Discord media endpoint (e.g., "c-sin").
     * Used when rtcRegion is null but we have historical media endpoint data.
     * Uses epsilon-greedy exploration to try nodes without affinity data.
     * @param regionPrefix - The Discord media endpoint region prefix (e.g., "c-sin")
     * @param excludeNodeId - Optional node ID to exclude from selection
     * @returns The best node for the region prefix, or null if no affinity data available
     */
    private selectNodeByRegionPrefix(
        regionPrefix: string,
        excludeNodeId?: string,
    ): QuaverNode | null {
        if (!this.regionAffinity) return null;

        // Find all nodes that have affinity data for this region prefix
        const nodeAffinityMap = new Map<string, { node: QuaverNode; minPing: number }>();
        const allNodeIds = Array.from(this.nodes.keys());

        for (const affinityData of this.affinityCache.values()) {
            if (affinityData.regionPrefix !== regionPrefix) continue;
            if (affinityData.nodeId === excludeNodeId) continue;

            const node = this.nodes.get(affinityData.nodeId);
            if (!node || !this.isNodeReady(node)) continue;

            const existing = nodeAffinityMap.get(affinityData.nodeId);
            if (existing) {
                existing.minPing = Math.min(existing.minPing, affinityData.avgPing);
            } else {
                nodeAffinityMap.set(affinityData.nodeId, { node, minPing: affinityData.avgPing });
            }
        }

        const unexploredNodes = this.findUnexploredNodesForRegionPrefix(
            allNodeIds,
            regionPrefix,
            excludeNodeId,
        );

        // Epsilon-greedy: explore nodes without data with probability explorationRate
        const explorationRate = settings.regionAffinity?.explorationRate ?? 0.15;
        if (unexploredNodes.length > 0 && Math.random() < explorationRate) {
            logger.debug(`Exploring unexplored node for region prefix ${regionPrefix} (exploration rate: ${explorationRate})`);
            return this.selectRandomNode(unexploredNodes);
        }

        // No affinity data at all and no unexplored nodes - return null to fallback
        if (nodeAffinityMap.size === 0 && unexploredNodes.length === 0) return null;

        // If we have no affinity data but have unexplored nodes, pick one to start building data
        if (nodeAffinityMap.size === 0) {
            logger.debug(`No affinity data for region prefix ${regionPrefix}, selecting unexplored node to build data`);
            return this.selectRandomNode(unexploredNodes);
        }

        const candidateNodes = this.collectCandidateNodes(nodeAffinityMap);
        const selectedNodes = this.selectNodesWithinThreshold(candidateNodes);

        return this.selectBestNodeFromCandidates(selectedNodes);
    }

    /**
     * Finds nodes that have no affinity data for any region prefix yet.
     * These are candidates for exploration to build up affinity data.
     * @param targetNodeIds - Node IDs that serve the target region
     * @param nodeAffinityMap - Map of nodes with existing affinity data
     * @param excludeNodeId - Optional node ID to exclude from selection
     * @returns Array of ready nodes without affinity data
     */
    private findUnexploredNodes(
        targetNodeIds: string[],
        nodeAffinityMap: Map<string, { node: QuaverNode; minPing: number }>,
        excludeNodeId?: string,
    ): QuaverNode[] {
        const unexplored: QuaverNode[] = [];

        for (const nodeId of targetNodeIds) {
            if (nodeId === excludeNodeId) continue;

            // Skip if we already have affinity data for this node
            if (nodeAffinityMap.has(nodeId)) continue;

            const node = this.nodes.get(nodeId);
            if (node && this.isNodeReady(node)) {
                unexplored.push(node);
            }
        }

        return unexplored;
    }

    /**
     * Finds nodes that have no affinity data for a specific region prefix.
     * These are candidates for exploration to build up affinity data.
     * @param allNodeIds - All available node IDs
     * @param regionPrefix - The region prefix to check for
     * @param excludeNodeId - Optional node ID to exclude from selection
     * @returns Array of ready nodes without affinity data for this region prefix
     */
    private findUnexploredNodesForRegionPrefix(
        allNodeIds: string[],
        regionPrefix: string,
        excludeNodeId?: string,
    ): QuaverNode[] {
        const unexplored: QuaverNode[] = [];

        for (const nodeId of allNodeIds) {
            if (nodeId === excludeNodeId) continue;

            const node = this.nodes.get(nodeId);
            if (!node || !this.isNodeReady(node)) continue;

            // Check if this node has any affinity data for this region prefix
            const hasData = Array.from(this.affinityCache.values()).some(
                (data): boolean => data.nodeId === nodeId && data.regionPrefix === regionPrefix
            );

            if (!hasData) {
                unexplored.push(node);
            }
        }

        return unexplored;
    }

    /**
     * Selects a random node from the given array.
     * @param nodes - Array of nodes to choose from
     * @returns A randomly selected node, or null if array is empty
     */
    private selectRandomNode(nodes: QuaverNode[]): QuaverNode | null {
        if (nodes.length === 0) return null;
        const randomIndex = Math.floor(Math.random() * nodes.length);
        return nodes[randomIndex] ?? null;
    }

    /**
     * Builds a map of nodes with their minimum ping for the target region.
     * Tracks minimum ping across all region prefixes to avoid skewing from fallback usage.
     */
    private buildNodeAffinityMap(
        targetNodeIds: string[],
        excludeNodeId?: string,
    ): Map<string, { node: QuaverNode; minPing: number }> {
        const nodeAffinityMap = new Map<string, { node: QuaverNode; minPing: number }>();

        for (const affinityData of this.affinityCache.values()) {
            const { nodeId, avgPing } = affinityData;

            if (nodeId === excludeNodeId || !targetNodeIds.includes(nodeId)) continue;

            const node = this.nodes.get(nodeId);
            if (!node || !this.isNodeReady(node)) continue;

            const existing = nodeAffinityMap.get(nodeId);
            if (existing) {
                existing.minPing = Math.min(existing.minPing, avgPing);
            } else {
                nodeAffinityMap.set(nodeId, { node, minPing: avgPing });
            }
        }

        return nodeAffinityMap;
    }

    /**
     * Converts the node affinity map to an array of candidate nodes with their ping data.
     */
    private collectCandidateNodes(
        nodeAffinityMap: Map<string, { node: QuaverNode; minPing: number }>
    ): Array<{ node: QuaverNode; nodeId: string; minPing: number }> {
        const candidates: Array<{ node: QuaverNode; nodeId: string; minPing: number }> = [];

        for (const [nodeId, { node, minPing }] of nodeAffinityMap.entries()) {
            candidates.push({ node, nodeId, minPing });
        }

        return candidates;
    }

    /**
     * Filters candidates by ping threshold, or returns all if none meet the threshold.
     */
    private selectNodesWithinThreshold(
        candidateNodes: Array<{ node: QuaverNode; nodeId: string; minPing: number }>
    ): Array<{ node: QuaverNode; nodeId: string; minPing: number }> {
        const maxPingMs = settings.regionAffinity?.maxPingMs ?? 50;
        const suitableNodes = candidateNodes.filter(({ minPing }): boolean => minPing <= maxPingMs);

        return suitableNodes.length > 0 ? suitableNodes : candidateNodes;
    }

    /**
     * Selects the best node from candidates by finding the lowest ping.
     * Uses penalty-based selection as a tiebreaker if multiple nodes have the same ping.
     */
    private selectBestNodeFromCandidates(
        selectedNodes: Array<{ node: QuaverNode; nodeId: string; minPing: number }>
    ): QuaverNode | null {
        const lowestPing = Math.min(...selectedNodes.map(({ minPing }): number => minPing));
        const bestNodes = selectedNodes.filter(({ minPing }): boolean => minPing === lowestPing);

        if (bestNodes.length > 1) {
            const nodeArray = bestNodes.map(({ node }): QuaverNode => node);
            return Penalties.findBestNode(nodeArray);
        }

        return bestNodes[0]?.node ?? null;
    }

    /**
     * Check if a node is ready (WebSocket connected and session active)
     */
    isNodeReady(node: QuaverNode): boolean {
        return (
            node.ws?.state === LavalinkWSClientState.Ready &&
            node.ws.active &&
            node.ws.session !== null
        );
    }

    /**
     * Get the best available node using penalty-based load balancing.
     * Considers CPU load, player count, and frame statistics to select optimal node.
     */
    private getNextAvailableNode(excludeNodeId?: string): QuaverNode | undefined {
        if (this.nodes.size === 0) return undefined;

        // Collect all ready nodes
        const readyNodes: QuaverNode[] = [];
        for (const [nodeId, node] of this.nodes.entries()) {
            if (nodeId === excludeNodeId) continue;
            if (this.isNodeReady(node)) {
                readyNodes.push(node);
            }
        }

        // Use penalty-based selection to find the best node
        if (readyNodes.length > 0) {
            return Penalties.findBestNode(readyNodes);
        }

        // No ready nodes found, return undefined
        return undefined;
    }

    /**
     * Check if any node is ready
     */
    get ready(): boolean {
        for (const node of this.nodes.values()) {
            if (this.isNodeReady(node)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Get the first ready node's WebSocket client (for compatibility)
     */
    get ws(): QuaverNode['ws'] | undefined {
        for (const node of this.nodes.values()) {
            if (this.isNodeReady(node)) {
                return node.ws;
            }
        }
        // Return first node's ws even if not ready
        return Array.from(this.nodes.values())[0]?.ws;
    }

    /**
     * Get the first ready node's REST client (for compatibility)
     */
    get rest(): QuaverNode['rest'] | undefined {
        for (const node of this.nodes.values()) {
            if (this.isNodeReady(node)) {
                return node.rest;
            }
        }
        // Return first node's rest even if not ready
        return Array.from(this.nodes.values())[0]?.rest;
    }

    /**
     * Get the first ready node's API client (for compatibility)
     */
    get api(): QuaverNode['api'] | undefined {
        for (const node of this.nodes.values()) {
            if (this.isNodeReady(node)) {
                return node.api;
            }
        }
        // Return first node's api even if not ready
        return Array.from(this.nodes.values())[0]?.api;
    }

    /**
     * Connect all nodes
     */
    connect(options?: { userId?: string; force?: boolean }): void {
        this.disconnecting = false;
        for (const node of this.nodes.values()) {
            node.connect(options);
        }
    }

    /**
     * Disconnect all nodes and clean up resources
     */
    disconnect(): void {
        this.disconnecting = true;
        // Clear pruning interval
        if (this.pruneInterval) {
            clearInterval(this.pruneInterval);
            this.pruneInterval = undefined;
        }

        for (const node of this.nodes.values()) {
            node.disconnect();
        }
    }
}
