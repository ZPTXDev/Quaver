import type { LavalinkPlayer } from './LavalinkPlayer';
import type { Filters, PlayerEffect } from './types';

export class PlayerEffects {
    readonly player: LavalinkPlayer;
    private effects: Map<string, Filters> = new Map();
    private effectQueue: Promise<unknown> = Promise.resolve();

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

    clear(): Promise<boolean> {
        return this.enqueue(async (): Promise<boolean> => {
            if (this.isEmpty) {
                return false;
            }
            await this.applyMap(new Map());
            this.effects.clear();
            return true;
        });
    }

    set(effect: PlayerEffect, enabled: boolean): Promise<boolean> {
        return this.enqueue(async (): Promise<boolean> => {
            if (this.effects.has(effect.id) === enabled) {
                return false;
            }
            await this.applyEffectChange(effect, enabled);
            return true;
        });
    }

    toggle(effect: PlayerEffect): Promise<boolean> {
        return this.enqueue(async (): Promise<boolean> => {
            const enable = !this.effects.has(effect.id);
            await this.applyEffectChange(effect, enable);
            return enable;
        });
    }

    private async applyEffectChange(
        effect: PlayerEffect,
        enable: boolean,
    ): Promise<void> {
        const nextEffects = new Map(this.effects);
        if (enable) {
            const filterKeys = this.getFilterTypes(effect);
            for (const existing of this.all) {
                const conflicts = this.getFilterTypes(existing).some(
                    (key): boolean => filterKeys.includes(key),
                );
                if (conflicts) {
                    nextEffects.delete(existing.id);
                }
            }
            nextEffects.set(effect.id, effect.filters);
        } else {
            nextEffects.delete(effect.id);
        }
        await this.applyMap(nextEffects);
        this.effects = nextEffects;
    }

    apply(): Promise<void> {
        return this.enqueue(async (): Promise<void> => {
            await this.applyMap(this.effects);
        });
    }

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const next = this.effectQueue.then(task, task);
        this.effectQueue = next.catch((): void => {
            void 0;
        });
        return next;
    }

    private async applyMap(effectMap: Map<string, Filters>): Promise<void> {
        let filters: Filters = {};
        const mergedPluginFilters: Record<string, unknown> = {};

        for (const effectFilters of effectMap.values()) {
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
