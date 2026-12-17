import { logger } from '#src/lib/logger';
import type { QuaverNode } from './QuaverNode';
import type { QuaverPlayer, QuaverPlayerJSON } from './QuaverPlayer';
import {
    BulkDestroyError,
    type FetchOptions,
    type Identifiable,
    type PlayerManager,
    type VoiceServerUpdate,
    type VoiceStateUpdate,
} from './lavalink';
import type { QuaverCluster } from './QuaverCluster';
import type { Guild, VoiceBasedChannel } from 'discord.js';

/**
 * ClusterPlayerManager routes player operations to the appropriate QuaverNode
 * based on region affinity and load balancing.
 */
export class ClusterPlayerManager implements PlayerManager<QuaverNode> {
    readonly cluster: QuaverCluster;
    private guildNodeMap: Map<string, string> = new Map();
    private pendingLookups: Map<string, Promise<string | null>> = new Map();
    private guildRegionPrefixMap: Map<string, string> = new Map();

    constructor(cluster: QuaverCluster) {
        this.cluster = cluster;
    }

    setNodeForGuild(guildId: string, nodeId: string): void {
        this.guildNodeMap.set(guildId, nodeId);
    }

    deleteNodeForGuild(guildId: string): void {
        this.guildNodeMap.delete(guildId);
    }

    getRegionPrefixForGuild(guildId: string): string | null {
        return this.guildRegionPrefixMap.get(guildId) ?? null;
    }

    /**
     * Get combined cache of all players across all nodes
     */
    get cache(): Map<string, QuaverPlayer<QuaverNode>> {
        const combined = new Map<string, QuaverPlayer<QuaverNode>>();
        for (const node of this.cluster.nodes.values()) {
            for (const [guildId, player] of node.players.cache) {
                combined.set(guildId, player as QuaverPlayer<QuaverNode>);
            }
        }
        return combined;
    }

    /**
     * Check if a player exists for the guild
     */
    has(guild: Identifiable): boolean {
        const guildId = typeof guild === 'string' ? guild : guild.id;
        return this.getNodeForGuild(guildId)?.players.has(guildId) ?? false;
    }

    /**
     * Resolve a player for the guild
     */
    resolve(guild: Identifiable): QuaverPlayer<QuaverNode> | undefined {
        const guildId = typeof guild === 'string' ? guild : guild.id;
        const node = this.getNodeForGuild(guildId);
        return node?.players.resolve(guildId) as QuaverPlayer<QuaverNode> | undefined;
    }

    /**
     * Get the node ID for a guild, verifying the player still exists.
     * Uses a lock to prevent race conditions during concurrent lookups.
     */
    getNodeIdForGuild(guildId: string): string | null {
        const nodeId = this.guildNodeMap.get(guildId);
        if (nodeId) {
            // Verify player still exists
            const node = this.cluster.nodes.get(nodeId);
            if (node && node.players.has(guildId)) {
                return nodeId;
            }
            // Clean up stale entry
            this.guildNodeMap.delete(guildId);
        }

        // Check if there's already a lookup in progress for this guild
        const pending = this.pendingLookups.get(guildId);
        if (pending) {
            // Another call is already searching, return null and let caller retry
            // This is acceptable since the other lookup will update the map
            return null;
        }

        // Start a new lookup and track it
        const lookupPromise = this.searchNodesForGuild(guildId);
        this.pendingLookups.set(guildId, lookupPromise);

        // Perform synchronous search (we need synchronous return)
        // Fallback: search all nodes directly
        for (const [id, node] of this.cluster.nodes.entries()) {
            if (node.players.has(guildId)) {
                // Update our tracking
                this.guildNodeMap.set(guildId, id);
                this.pendingLookups.delete(guildId);
                return id;
            }
        }

        this.pendingLookups.delete(guildId);
        return null;
    }

    /**
     * Asynchronous helper for searching nodes (tracked to prevent concurrent searches)
     */
    private async searchNodesForGuild(guildId: string): Promise<string | null> {
        for (const [id, node] of this.cluster.nodes.entries()) {
            if (node.players.has(guildId)) {
                this.guildNodeMap.set(guildId, id);
                return id;
            }
        }
        return null;
    }

    /**
     * Fetch players from all nodes
     */
    fetch(cache?: boolean): Promise<QuaverPlayer<QuaverNode>[]>;
    fetch(guild: Identifiable, options?: FetchOptions): Promise<QuaverPlayer<QuaverNode> | undefined>;
    async fetch(
        guildOrCache?: Identifiable | boolean,
        options?: FetchOptions,
    ): Promise<QuaverPlayer<QuaverNode>[] | QuaverPlayer<QuaverNode> | undefined> {
        if (typeof guildOrCache === 'boolean' || guildOrCache === undefined) {
            // Fetch all players
            const allPlayers: QuaverPlayer<QuaverNode>[] = [];
            // Convert undefined to false for explicit boolean selection
            const cacheFlag = typeof guildOrCache === 'boolean' ? guildOrCache : false;
            for (const node of this.cluster.nodes.values()) {
                if (!this.cluster.isNodeReady(node)) continue;
                try {
                    const players = await node.players.fetch(cacheFlag);
                    allPlayers.push(...(players as QuaverPlayer<QuaverNode>[]));
                } catch (error) {
                    logger.warn({
                        message: `Failed to fetch players from node ${node.options.info.host}:${node.options.info.port}: ${error instanceof Error ? error.message : String(error)}`,
                        label: 'Lavalink',
                    });
                }
            }
            return allPlayers;
        }

        // Fetch specific guild's player
        const guildId = typeof guildOrCache === 'string' ? guildOrCache : guildOrCache.id;
        const node = this.getNodeForGuild(guildId);
        if (!node) return undefined;
        if (!options?.force && node.players.cache.has(guildId)) {
            return node.players.cache.get(guildId);
        }
        if (!this.cluster.isNodeReady(node)) {
            return node.players.cache.get(guildId);
        }
        try {
            return (await node.players.fetch(guildId, options)) as QuaverPlayer<QuaverNode> | undefined;
        } catch (error) {
            logger.warn({
                message: `Failed to fetch player for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'Lavalink',
            });
            return node.players.cache.get(guildId);
        }
    }

    /**
     * Create a player on the best available node
     */
    create(guild: Guild, voiceChannelId?: string): QuaverPlayer<QuaverNode> {
        const guildId = guild.id;

        // Check if player already exists
        const existing = this.resolve(guildId);
        if (existing) return existing;

        // Select best node based on voice region if available
        // Try to get the target voice channel to read its rtcRegion
        let voiceChannel = guild.members.me?.voice?.channel;
        if (!voiceChannel && voiceChannelId) {
            // Bot isn't in voice yet, but we know where it's going - get that channel
            voiceChannel = guild.channels.cache.get(voiceChannelId) as VoiceBasedChannel | undefined;
        }
        const rtcRegion = voiceChannel?.rtcRegion ?? null;

        // If no rtcRegion, check if we have historical region prefix data for this guild
        const regionPrefix = rtcRegion ? null : this.guildRegionPrefixMap.get(guildId) ?? null;

        const node = this.cluster.getNodeForRegion(rtcRegion, regionPrefix);
        if (!node) {
            throw new Error('No available Lavalink nodes');
        }

        // Create player on selected node
        const player = node.players.create(guild) as QuaverPlayer<QuaverNode>;
        
        // Track which node this guild is on
        const nodeId = Array.from(this.cluster.nodes.entries())
            .find(([, n]: [string, QuaverNode]): boolean => n === node)?.[0];
        if (nodeId) {
            this.guildNodeMap.set(guildId, nodeId);
        }

        return player;
    }

    /**
     * Create a player from JSON data (for restoration after restart)
     */
    async createFromJSON(
        guild: Guild,
        data: QuaverPlayerJSON,
        resumed = false,
    ): Promise<QuaverPlayer<QuaverNode>> {
        // Check if player already exists on a node
        let node = this.getNodeForGuild(guild.id);
        
        // If no existing node, select best node based on voice region
        if (!node) {
            const voiceChannel = guild.members.me?.voice?.channel;
            const rtcRegion = voiceChannel?.rtcRegion ?? null;
            const regionPrefix = rtcRegion ? null : this.guildRegionPrefixMap.get(guild.id) ?? null;
            node = this.cluster.getNodeForRegion(rtcRegion, regionPrefix);
            if (!node) {
                throw new Error('No available Lavalink nodes');
            }
            
            // Track which node this guild is on
            const nodeId = Array.from(this.cluster.nodes.entries())
                .find(([, n]: [string, QuaverNode]): boolean => n === node)?.[0];
            if (nodeId) {
                this.guildNodeMap.set(guild.id, nodeId);
            }
        }
        
        // Delegate to the node's player manager
        return node.players.createFromJSON(guild, data, resumed) as Promise<QuaverPlayer<QuaverNode>>;
    }

    /**
     * Detach a cached player entry only if it is still the exact instance for guildId.
     */
    detachPlayerIfSame(
        guildId: string,
        target: QuaverPlayer<QuaverNode>,
    ): void {
        const node = this.getNodeForGuild(guildId);
        if (!node) return;
        if (node.players.cache.get(guildId) === target) {
            node.players.cache.delete(guildId);
            this.guildNodeMap.delete(guildId);
        }
    }

    /**
     * Destroy player(s)
     */
    destroy(guild: Identifiable, force?: boolean): Promise<boolean>;
    destroy(): Promise<number>;
    async destroy(guild?: Identifiable, force?: boolean): Promise<boolean | number> {
        if (!guild) {
            return this.destroyAllPlayers();
        }

        const guildId = typeof guild === 'string' ? guild : guild.id;
        const node = this.getNodeForGuild(guildId);
        if (!node) {
            this.guildNodeMap.delete(guildId);
            return false;
        }
        const hadCachedPlayer = node.players.has(guildId);
        try {
            const result = await node.players.destroy(guildId, force);
            if (result || !node.players.has(guildId)) {
                this.guildNodeMap.delete(guildId);
            }
            return result;
        } catch (error) {
            logger.warn({
                message: `Failed to destroy player for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'Lavalink',
            });
            node.players.cache.delete(guildId);
            this.guildNodeMap.delete(guildId);
            return hadCachedPlayer;
        }
    }

    private async destroyAllPlayers(): Promise<number> {
        let count = 0;
        for (const node of this.cluster.nodes.values()) {
            if (!this.cluster.isNodeReady(node)) {
                node.players.cache.clear();
                continue;
            }
            try {
                count += await node.players.destroy();
            } catch (error) {
                if (error instanceof BulkDestroyError) {
                    count += error.destroyedCount;
                }
                logger.warn({
                    message: `Failed to destroy players on node ${node.options.info.host}:${node.options.info.port}: ${error instanceof Error ? error.message : String(error)}`,
                    label: 'Lavalink',
                });
            }
        }
        for (const [guildId, nodeId] of Array.from(
            this.guildNodeMap.entries(),
        )) {
            const node = this.cluster.nodes.get(nodeId);
            if (!node || !node.players.has(guildId)) {
                this.guildNodeMap.delete(guildId);
            }
        }
        return count;
    }

    /**
     * Extracts the region prefix from a Discord media endpoint URL.
     * Example: 'c-sin13-f16265ef.discord.media' -> 'c-sin'
     */
    private extractRegionPrefix(endpoint: string): string | null {
        const cleaned = endpoint.replace(/^https?:\/\//, '');
        const match = cleaned.match(/^([a-z]+-[a-z]+)/);
        return match ? match[1] : null;
    }

    /**
     * Handle voice updates (route to appropriate node)
     */
    async handleVoiceUpdate(update: VoiceStateUpdate | VoiceServerUpdate): Promise<boolean> {
        const guildId = update.guild_id;

        // If this is a VoiceServerUpdate, validate and store the endpoint
        if ('endpoint' in update) {
            // Skip invalid voice server updates (null endpoint can occur during disconnection)
            // Forwarding these to Lavalink causes "Unable to encode request body" errors
            if (!update.endpoint) {
                return false;
            }
            const regionPrefix = this.extractRegionPrefix(update.endpoint);
            if (regionPrefix) {
                this.guildRegionPrefixMap.set(guildId, regionPrefix);
            }
        }

        const node = this.getNodeForGuild(guildId);

        if (!node) {
            // If no node assigned yet, this might be the first voice update
            // Just return false, player will be created later
            return false;
        }

        try {
            return await node.players.handleVoiceUpdate(update);
        } catch (error) {
            logger.warn({
                message: `Failed to forward voice update for guild ${guildId}: ${error instanceof Error ? error.message : String(error)}`,
                label: 'Lavalink',
            });
            return false;
        }
    }

    /**
     * Get the node that a guild's player is on
     */
    private getNodeForGuild(guildId: string): QuaverNode | undefined {
        const nodeId = this.guildNodeMap.get(guildId);
        if (nodeId) {
            return this.cluster.nodes.get(nodeId);
        }

        // Check if player exists on any node
        for (const [id, node] of this.cluster.nodes) {
            if (node.players.has(guildId)) {
                this.guildNodeMap.set(guildId, id);
                return node;
            }
        }

        return undefined;
    }
}
