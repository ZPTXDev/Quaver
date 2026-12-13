import type { LavalinkPlayer } from './LavalinkPlayer';
import type { Filters, PlayerEffect } from './types';

export class PlayerEffects {
    readonly player: LavalinkPlayer;
    private readonly effects: Map<string, Filters> = new Map();

    constructor(player: LavalinkPlayer) {
        this.player = player;
    }

    get all(): PlayerEffect[] {
        return Array.from(this.effects.entries()).map(
            ([id, filters]): PlayerEffect => ({ id, filters }),
        );
    }

    get active(): number {
        return this.effects.size;
    }

    get isEmpty(): boolean {
        return this.effects.size === 0;
    }

    has(id: string): boolean {
        return this.effects.has(id);
    }

    sync(activeEffects: PlayerEffect[]): void {
        this.effects.clear();
        for (const effect of activeEffects) {
            this.effects.set(effect.id, effect.filters);
        }
    }

    async clear(): Promise<boolean> {
        if (this.isEmpty) {
            return false;
        }
        this.effects.clear();
        await this.apply();
        return true;
    }

    async toggle(effect: PlayerEffect): Promise<boolean> {
        const enable = !this.effects.has(effect.id);
        if (enable) {
            const filterKeys = this.getFilterTypes(effect);
            for (const existing of this.all) {
                const conflicts = this.getFilterTypes(existing).some(
                    (key): boolean => filterKeys.includes(key),
                );
                if (conflicts) {
                    this.effects.delete(existing.id);
                }
            }
            this.effects.set(effect.id, effect.filters);
        } else {
            this.effects.delete(effect.id);
        }
        await this.apply();
        return enable;
    }

    async apply(): Promise<void> {
        let filters: Filters = {};
        const mergedPluginFilters: Record<string, unknown> = {};

        for (const effectFilters of this.effects.values()) {
            const { pluginFilters, ...data } = effectFilters;
            filters = Object.assign(filters, data);
            if (pluginFilters) {
                Object.assign(mergedPluginFilters, pluginFilters);
            }
        }

        if (Object.keys(mergedPluginFilters).length > 0) {
            filters.pluginFilters = mergedPluginFilters;
        }

        await this.player.setFilters(filters);
    }

    toJSON(): PlayerEffect[] {
        return [...this.all];
    }

    private getFilterTypes(effect: PlayerEffect): string[] {
        return Object.keys(effect.filters);
    }
}
