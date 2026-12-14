import type { LavalinkNode } from './LavalinkNode';
import type { LavalinkPlayer } from './LavalinkPlayer';
import {
    type FetchOptions,
    getId,
    type Identifiable,
    type PlayerManager,
    type VoiceServerUpdate,
    type VoiceStateUpdate,
} from './types';

export class BulkDestroyError extends AggregateError {
    readonly destroyedCount: number;

    constructor(
        errors: unknown[],
        destroyedCount: number,
        message = 'Failed to destroy one or more players.',
    ) {
        super(errors, message);
        this.name = 'BulkDestroyError';
        this.destroyedCount = destroyedCount;
    }
}

export class LavalinkPlayerManager<
    TNode extends LavalinkNode = LavalinkNode,
> implements PlayerManager<TNode> {
    readonly node: TNode;
    readonly cache: Map<string, LavalinkPlayer<TNode>> = new Map();

    constructor(node: TNode) {
        this.node = node;
    }

    has(guild: Identifiable): boolean {
        return this.cache.has(getId(guild));
    }

    resolve(guild: Identifiable): LavalinkPlayer<TNode> | undefined {
        return this.cache.get(getId(guild));
    }

    create(guild: Identifiable): LavalinkPlayer<TNode> {
        const guildId = getId(guild);
        const existing = this.cache.get(guildId);
        if (existing) {
            return existing;
        }
        const created = this.node.createPlayer(guildId);
        this.cache.set(guildId, created);
        return created;
    }

    fetch(cache?: boolean): Promise<LavalinkPlayer<TNode>[]>;
    fetch(
        guild: Identifiable,
        options?: FetchOptions,
    ): Promise<LavalinkPlayer<TNode> | undefined>;
    async fetch(
        cacheOrGuild?: boolean | Identifiable,
        options: FetchOptions = {},
    ): Promise<LavalinkPlayer<TNode>[] | LavalinkPlayer<TNode> | undefined> {
        if (typeof cacheOrGuild === 'boolean' || cacheOrGuild === undefined) {
            const cacheFlag = cacheOrGuild ?? false;
            const response = (await this.node.ws.session?.players()) ?? [];
            return response.map((playerData): LavalinkPlayer<TNode> => {
                const instance = cacheFlag
                    ? this.create(playerData.guildId)
                    : this.node.createPlayer(playerData.guildId);
                return instance.patch(playerData);
            });
        }

        const guildId = getId(cacheOrGuild);
        const cached = this.cache.get(guildId);
        if (!options.force && cached) {
            return cached;
        }

        const fetched = await this.node.ws.session
            ?.player(guildId)
            ?.fetchOrNull();
        if (fetched) {
            const instance = options.cache
                ? (cached ?? this.create(guildId))
                : this.node.createPlayer(guildId);
            return instance.patch(fetched);
        }
        return undefined;
    }

    destroy(): Promise<number>;
    destroy(guild: Identifiable, force?: boolean): Promise<boolean>;
    async destroy(
        guild?: Identifiable,
        force = false,
    ): Promise<boolean | number> {
        if (guild === undefined) {
            const entries = Array.from(this.cache.entries());
            const results = await Promise.allSettled(
                entries.map(
                    ([, playerItem]): Promise<boolean> =>
                        playerItem.api.remove(),
                ),
            );
            let destroyedCount = 0;
            const errors: unknown[] = [];
            for (let i = 0; i < entries.length; i++) {
                const [guildId, playerItem] = entries[i];
                const result = results[i];
                if (result.status === 'fulfilled') {
                    if (this.cache.get(guildId) === playerItem) {
                        this.cache.delete(guildId);
                    }
                    if (result.value) {
                        destroyedCount++;
                    }
                } else {
                    errors.push(result.reason);
                }
            }
            if (errors.length > 0) {
                throw new BulkDestroyError(errors, destroyedCount);
            }
            return destroyedCount;
        }

        const guildId = getId(guild);
        const existing = this.resolve(guildId);
        this.cache.delete(guildId);
        if (!existing) {
            if (force) {
                return (
                    (await this.node.ws.session?.player(guildId)?.remove()) ??
                    false
                );
            }
            return false;
        }
        return existing.api.remove();
    }

    handleVoiceUpdate(
        update: VoiceStateUpdate | VoiceServerUpdate,
    ): Promise<boolean> {
        return (
            this.resolve(update.guild_id)?.voice.handleVoiceUpdate(update) ??
            Promise.resolve(false)
        );
    }
}
