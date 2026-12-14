import { describe, expect, it } from 'vitest';
import { Penalties } from '../Penalties';
import type { QuaverNode } from '../QuaverNode';

function makeNode(
    stats: {
        players: number;
        cpu: { systemLoad: number; lavalinkLoad: number };
        frameStats?: { sent: number; nulled: number; deficit: number } | null;
    } | null,
): QuaverNode {
    return { stats } as unknown as QuaverNode;
}

describe('Penalties', () => {
    it('returns MAX_SAFE_INTEGER when node stats are missing and computes full weighted penalty otherwise', () => {
        expect(Penalties.calculate(makeNode(null))).toBe(Number.MAX_SAFE_INTEGER);

        const light = makeNode({
            players: 2,
            cpu: { systemLoad: 0.1, lavalinkLoad: 0 },
            frameStats: null,
        });
        expect(Penalties.calculate(light)).toBe(-8);

        const heavy = makeNode({
            players: 5,
            cpu: { systemLoad: 0.6, lavalinkLoad: 0.7 },
            frameStats: { sent: 100, nulled: 3, deficit: 4 },
        });
        const expectedHeavy =
            Penalties.calculateCpuPenalty({
                systemLoad: 0.6,
                lavalinkLoad: 0.7,
            }) +
            5 +
            3 * 2 +
            4 * 1.5;
        expect(Penalties.calculate(heavy)).toBeCloseTo(expectedHeavy, 6);
    });

    it('calculates CPU penalties across low and high load thresholds', () => {
        expect(
            Penalties.calculateCpuPenalty({
                systemLoad: 0.2,
                lavalinkLoad: 0.5,
            }),
        ).toBeCloseTo(-4.5, 6);

        const high = Penalties.calculateCpuPenalty({
            systemLoad: 0.8,
            lavalinkLoad: 0.9,
        });
        expect(high).toBeGreaterThan(100);
    });

    it('selects the best node by lowest penalty and handles empty or single-node lists', () => {
        expect(Penalties.findBestNode([])).toBeUndefined();

        const only = makeNode(null);
        expect(Penalties.findBestNode([only])).toBe(only);

        const noStats = makeNode(null);
        const loaded = makeNode({
            players: 20,
            cpu: { systemLoad: 0.7, lavalinkLoad: 0.6 },
            frameStats: { sent: 50, nulled: 5, deficit: 2 },
        });
        const idle = makeNode({
            players: 0,
            cpu: { systemLoad: 0.05, lavalinkLoad: 0.02 },
            frameStats: { sent: 100, nulled: 0, deficit: 0 },
        });

        expect(Penalties.findBestNode([noStats, loaded, idle])).toBe(idle);
        expect(Penalties.findBestNode([noStats, loaded])).toBe(loaded);
    });
});
