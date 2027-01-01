import type { QuaverChannels } from '#src/lib/util';
import type { Guild } from 'discord.js';
import {
    type FetchOptions,
    type Identifiable,
    LavalinkPlayerManager,
} from './lavalink';
import type { QuaverNode } from './QuaverNode';
import {
    QUAVER_EFFECTS,
    QuaverPlayer,
    type QuaverPlayerJSON,
} from './QuaverPlayer';

export class QuaverPlayerManager<
    TNode extends QuaverNode = QuaverNode,
> extends LavalinkPlayerManager<TNode> {
    cache: Map<string, QuaverPlayer<TNode>> = new Map();

    resolve(guild: Identifiable): QuaverPlayer<TNode> | undefined {
        return super.resolve(guild) as QuaverPlayer<TNode> | undefined;
    }

    /**
     * Get the node ID for a guild (returns null for single-node setup)
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    getNodeIdForGuild(_guildId: string): string | null {
        return null;
    }

    create(guild: Guild): QuaverPlayer<TNode> {
        if (this.has(guild.id)) {
            return this.resolve(guild.id)!;
        }
        const guildId = guild.id;
        const player = new QuaverPlayer(this.node, guild);
        this.cache.set(guildId, player);
        return player;
    }

    async createFromJSON(
        guild: Guild,
        data: QuaverPlayerJSON,
        resumed = false,
    ): Promise<QuaverPlayer<TNode>> {
        if (data.version !== 1) {
            throw new Error(
                `Unsupported QuaverPlayerJSON version: ${data.version}`,
            );
        }
        const channel = await guild.channels.fetch(data.textChannelId);
        const hadExisting = this.has(guild.id);
        const player = this.create(guild);
        player.queue.channel = channel as QuaverChannels;

        try {
            this.restoreQueueState(player, data);
            this.restoreMemoryState(player, data);
            player.sessionLogs = data.sessionLogs ? [...data.sessionLogs] : [];

            await this.restoreEffectsAndPlayback(player, data, resumed);

            if (player.memory.shuffle || player.memory.alternate) {
                player.recomputeQueue();
            }
            return player;
        } catch (error) {
            if (!hadExisting && this.cache.get(guild.id) === player) {
                this.cache.delete(guild.id);
            }
            throw error;
        }
    }

    /**
     * Restores queue state from JSON data
     */
    private restoreQueueState(player: QuaverPlayer<TNode>, data: QuaverPlayerJSON): void {
        player.queue.current = data.queue.current ?? null;
        player.queue.tracks = [...data.queue.tracks];
        player.queue.setLoop(data.loop);
    }

    /**
     * Restores memory state from JSON data
     */
    private restoreMemoryState(player: QuaverPlayer<TNode>, data: QuaverPlayerJSON): void {
        player.memory.shuffle = data.memory.shuffle;
        player.memory.alternate = data.memory.alternate;
        player.memory.originalQueue = data.memory.originalQueue
            ? [...data.memory.originalQueue]
            : undefined;
        player.memory.shuffledQueue = data.memory.shuffledQueue
            ? [...data.memory.shuffledQueue]
            : undefined;
        player.memory.failureCount = data.memory.failureCount;
        player.memory.skip = data.memory.skip
            ? {
                  required: data.memory.skip.required,
                  users: [...data.memory.skip.users],
              }
            : undefined;
        player.memory.adPlaytimeMs = data.memory.adPlaytimeMs ?? 0;
        player.memory.preAdPlaytimeMs = data.memory.preAdPlaytimeMs;
        player.memory.isAdPlaying = data.memory.isAdPlaying ?? false;
        player.memory.savedFilters = data.memory.savedFilters;
        player.memory.trackStartTime = data.memory.trackStartTime;
        player.memory.previousVolume =
            data.volume === 0 ? data.memory.previousVolume : undefined;
        // Don't restore currentNowPlayingMessageId to prevent interaction with stale messages
        player.memory.currentNowPlayingMessageId = undefined;
    }

    /**
     * Restores effects and playback state from JSON data
     */
    private async restoreEffectsAndPlayback(
        player: QuaverPlayer<TNode>,
        data: QuaverPlayerJSON,
        resumed: boolean,
    ): Promise<void> {
        if (resumed) {
            const foundOnSession = await player.fetch();
            const sessionMatches =
                !player.node?.ws?.session?.id ||
                !player.api?.session?.id ||
                player.node.ws.session.id === player.api.session.id;
            if (foundOnSession && sessionMatches) {
                player.restoredFromResumedSession = true;
                player.memory.bassboost = data.effects.bassboost;
                player.memory.nightcore = data.effects.nightcore;
                player.effects.sync([
                    ...(data.effects.bassboost ? [QUAVER_EFFECTS.bassboost] : []),
                    ...(data.effects.nightcore ? [QUAVER_EFFECTS.nightcore] : []),
                ]);
                return;
            }
        }
        player.restoredFromResumedSession = false;
        if (data.effects.bassboost !== player.memory.bassboost) {
            await player.setBassboost(data.effects.bassboost);
        }
        if (data.effects.nightcore !== player.memory.nightcore) {
            await player.setNightcore(data.effects.nightcore);
        }
        await player.setVolumeTo(data.volume);
        // setVolumeTo captures the default volume when restoring a muted player,
        // so restore the saved previous volume instead of overwriting it.
        if (data.volume === 0 && data.memory.previousVolume !== undefined) {
            player.memory.previousVolume = data.memory.previousVolume;
        } else {
            delete player.memory.previousVolume;
        }
        if (data.paused && !player.paused) {
            await player.setPause(true);
        }
    }

    fetch(cache?: boolean): Promise<QuaverPlayer<TNode>[]>;
    fetch(
        guild: Identifiable,
        options?: FetchOptions,
    ): Promise<QuaverPlayer<TNode>>;
    async fetch(
        cacheOrGuild?: boolean | Identifiable,
        options?: FetchOptions,
    ): Promise<QuaverPlayer<TNode>[] | QuaverPlayer<TNode>> {
        if (typeof cacheOrGuild === 'boolean') {
            const response = (await this.node.ws.session?.players()) ?? [];
            return response.map((data): QuaverPlayer<TNode> => {
                const guild = this.node.client.guilds.cache.get(data.guildId);
                if (!guild) {
                    throw new Error(`Guild ${data.guildId} not found`);
                }
                const player = cacheOrGuild
                    ? this.create(guild)
                    : new QuaverPlayer(this.node, guild);
                return player.patch(data);
            });
        }
        const guildId =
            typeof cacheOrGuild === 'string' ? cacheOrGuild : cacheOrGuild.id;
        let player = this.cache.get(guildId);
        if (!options?.force && player) {
            return player;
        }
        const data = await this.node.ws.session?.player(guildId)?.fetchOrNull();
        if (data) {
            const guild = this.node.client.guilds.cache.get(guildId);
            if (!guild) {
                throw new Error(`Guild ${guildId} not found`);
            }
            player = options?.cache
                ? (player ?? this.create(guild))
                : new QuaverPlayer(this.node, guild);
            return player.patch(data);
        }
        return undefined;
    }
}
