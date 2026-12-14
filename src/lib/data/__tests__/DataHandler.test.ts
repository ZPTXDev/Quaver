import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Keyv from 'keyv';
import { afterEach, describe, expect, it } from 'vitest';
import { data, DataHandler } from '../index';

describe('DataHandler module', () => {
    const tempDirs: string[] = [];
    const handlers: DataHandler[] = [];

    function createHandler(): DataHandler {
        const dir = mkdtempSync(join(tmpdir(), 'quaver-data-'));
        tempDirs.push(dir);
        const handler = new DataHandler({
            cache: `sqlite://${join(dir, 'test.sqlite')}`,
            namespace: 'guild',
        });
        handlers.push(handler);
        return handler;
    }

    afterEach(async () => {
        while (handlers.length > 0) {
            const h = handlers.pop()!;
            await h.instance.disconnect();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('returns undefined for missing keys and false when unsetting non-existent keys', async () => {
        const handler = createHandler();
        await expect(handler.get('guild-1', 'settings.locale')).resolves.toBeUndefined();
        await expect(handler.unset('guild-1', 'settings.locale')).resolves.toBe(
            false,
        );
    });

    it('sets, gets, and unsets nested properties while preserving siblings', async () => {
        const handler = createHandler();
        await expect(
            handler.set('guild-1', 'settings.locale', 'en'),
        ).resolves.toBe(true);
        await handler.set('guild-1', 'settings.stay.enabled', true);

        await expect(handler.get('guild-1', 'settings.locale')).resolves.toBe(
            'en',
        );
        await expect(
            handler.get('guild-1', 'settings.stay.enabled'),
        ).resolves.toBe(true);

        await expect(handler.unset('guild-1', 'settings.locale')).resolves.toBe(
            true,
        );
        await expect(handler.get('guild-1', 'settings.locale')).resolves.toBeUndefined();
        await expect(
            handler.get('guild-1', 'settings.stay.enabled'),
        ).resolves.toBe(true);
    });

    it('exposes the secondary Keyv instance and global data store shape', () => {
        const handler = createHandler();
        expect(handler.instance).toBeInstanceOf(Keyv);
        expect(data).toEqual({ guild: null, cache: null });
    });
});
