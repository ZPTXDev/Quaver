import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegionAffinity } from '../RegionAffinity';

describe('RegionAffinity', () => {
    const instances: RegionAffinity[] = [];
    const tempDirs: string[] = [];

    function createAffinity(): RegionAffinity {
        const dir = mkdtempSync(join(tmpdir(), 'quaver-affinity-'));
        tempDirs.push(dir);
        const affinity = new RegionAffinity(
            `sqlite://${join(dir, 'affinity.sqlite')}`,
        );
        instances.push(affinity);
        return affinity;
    }

    afterEach(async () => {
        vi.restoreAllMocks();
        while (instances.length > 0) {
            const inst = instances.pop()!;
            await (inst as any).keyv.disconnect();
        }
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    it('stores EMA smoothed ping measurements and parses host:port node IDs', async () => {
        const affinity = createAffinity();

        await affinity.upsertAffinity('node-a:2333', 'c-sin', 40);
        await affinity.upsertAffinity('node-a:2333', 'c-sin', 60);
        await affinity.upsertAffinity('node-b:2334', 'c-use', 120);

        const entries = await affinity.getAllNodes(60_000);
        expect(entries).toHaveLength(2);

        const sin = entries.find((e) => e.nodeId === 'node-a:2333');
        expect(sin).toMatchObject({
            nodeId: 'node-a:2333',
            regionPrefix: 'c-sin',
        });
        expect(sin?.data.avgPing).toBe(50);

        const use = entries.find((e) => e.nodeId === 'node-b:2334');
        expect(use?.data.avgPing).toBe(120);
    });

    it('filters and prunes stale entries while handling missing iterator or malformed keys', async () => {
        const affinity = createAffinity();
        const nowSpy = vi.spyOn(Date, 'now');

        nowSpy.mockReturnValue(1_000);
        await affinity.upsertAffinity('old-node:2333', 'c-sin', 30);

        nowSpy.mockReturnValue(10_000);
        await affinity.upsertAffinity('fresh-node:2333', 'c-sin', 20);
        await (affinity as any).keyv.set('malformed-no-colon', {
            regionPrefix: 'x',
            avgPing: 10,
            lastUpdated: 10_000,
        });

        nowSpy.mockReturnValue(12_000);
        const activeBeforePrune = await affinity.getAllNodes(5_000);
        expect(activeBeforePrune.map((e) => e.nodeId)).toEqual([
            'fresh-node:2333',
        ]);

        await affinity.pruneStaleEntries(5_000);
        const afterPrune = await affinity.getAllNodes(100_000);
        expect(afterPrune.map((e) => e.nodeId)).toEqual(['fresh-node:2333']);

        (affinity as any).keyv.iterator = undefined;
        expect(await affinity.getAllNodes(5_000)).toEqual([]);
        await expect(affinity.pruneStaleEntries(5_000)).resolves.toBeUndefined();
    });
});
