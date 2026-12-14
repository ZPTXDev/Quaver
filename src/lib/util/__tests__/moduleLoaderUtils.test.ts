import EventEmitter from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    loadEventHandlers,
    loadInteractionHandlerMaps,
    processFolderPaths,
} from '../moduleLoaderUtils';

describe('moduleLoaderUtils', () => {
    const tempDirs: string[] = [];

    function createTempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('processFolderPaths', () => {
        it('returns immediately for empty path arrays and empty directories', async () => {
            const cb = vi.fn();
            await processFolderPaths([], cb);
            expect(cb).not.toHaveBeenCalled();

            const emptyDir = createTempDir('quaver-empty-');
            await processFolderPaths(emptyDir, cb);
            expect(cb).not.toHaveBeenCalled();
        });

        it('handles single-file folders with both sync and async callbacks', async () => {
            const dir = createTempDir('quaver-single-');
            writeFileSync(join(dir, 'one.txt'), '1');

            const syncSeen: string[] = [];
            await processFolderPaths(dir, (file) => {
                syncSeen.push(file.name);
            });
            expect(syncSeen).toEqual(['one.txt']);

            const asyncSeen: string[] = [];
            await processFolderPaths(dir, async (file) => {
                await Promise.resolve();
                asyncSeen.push(file.name);
            });
            expect(asyncSeen).toEqual(['one.txt']);
        });

        it('handles multi-file folders concurrently and sequentially', async () => {
            const dir1 = createTempDir('quaver-multi1-');
            const dir2 = createTempDir('quaver-multi2-');
            writeFileSync(join(dir1, 'a.txt'), 'a');
            writeFileSync(join(dir1, 'b.txt'), 'b');
            writeFileSync(join(dir2, 'c.txt'), 'c');

            const concurrentAsyncSeen: string[] = [];
            await processFolderPaths(
                [dir1, dir2],
                async (file) => {
                    await Promise.resolve();
                    concurrentAsyncSeen.push(file.name);
                },
                { isFileConcurrent: true, isFolderConcurrent: true },
            );
            expect(concurrentAsyncSeen.sort()).toEqual([
                'a.txt',
                'b.txt',
                'c.txt',
            ]);

            const sequentialSeen: string[] = [];
            await processFolderPaths(
                [dir1, dir2],
                async (file) => {
                    await Promise.resolve();
                    sequentialSeen.push(file.name);
                },
                { isFileConcurrent: false, isFolderConcurrent: false },
            );
            expect(sequentialSeen.sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);

            const syncMultiSeen: string[] = [];
            await processFolderPaths(dir1, (file) => {
                syncMultiSeen.push(file.name);
            });
            expect(syncMultiSeen.sort()).toEqual(['a.txt', 'b.txt']);
        });
    });

    describe('loadInteractionHandlerMaps', () => {
        it('loads handlers keyed by data.name, command.name, or name while skipping invalid entries', async () => {
            const base = createTempDir('quaver-interactions-');
            const commandsDir = join(base, 'commands');
            const buttonsDir = join(base, 'buttons');
            const unknownDir = join(base, 'unknown');
            mkdirSync(commandsDir);
            mkdirSync(buttonsDir);
            mkdirSync(unknownDir);
            mkdirSync(join(commandsDir, 'nestedDir'));

            writeFileSync(
                join(commandsDir, 'play.mjs'),
                'export default { data: { name: "play" }, execute: () => "play" };',
            );
            writeFileSync(
                join(commandsDir, 'alt.mjs'),
                'export default { command: { name: "alt" }, execute: () => "alt" };',
            );
            writeFileSync(
                join(commandsDir, 'empty.mjs'),
                'export const notDefault = 1;',
            );
            writeFileSync(join(commandsDir, 'readme.txt'), 'ignored');
            writeFileSync(
                join(buttonsDir, 'skip.mjs'),
                'export default { name: "skip", execute: () => "skip" };',
            );
            writeFileSync(
                join(unknownDir, 'ignored.mjs'),
                'export default { name: "ignored" };',
            );

            const maps = {
                commands: new Map<string, unknown>(),
                buttons: new Map<string, unknown>(),
            };

            await loadInteractionHandlerMaps(
                [commandsDir, buttonsDir, unknownDir],
                maps,
            );

            expect(maps.commands.has('play')).toBe(true);
            expect(maps.commands.has('alt')).toBe(true);
            expect(maps.commands.size).toBe(2);
            expect(maps.buttons.has('skip')).toBe(true);
            expect(maps.buttons.size).toBe(1);
        });

        it('invokes processFileOverride when supplied', async () => {
            const base = createTempDir('quaver-override-');
            writeFileSync(join(base, 'file.mjs'), 'export default {};');
            const override = vi.fn(async () => undefined);
            await loadInteractionHandlerMaps(
                base,
                { custom: new Map() },
                { isFileConcurrent: false },
                override,
            );
            expect(override).toHaveBeenCalledTimes(1);
        });
    });

    describe('loadEventHandlers', () => {
        it('registers on, once, prependListener, and prependOnceListener with prepended args', async () => {
            const dir = createTempDir('quaver-events-');
            mkdirSync(join(dir, 'subdir'));
            writeFileSync(join(dir, 'ignored.md'), 'not code');
            writeFileSync(
                join(dir, 'noDefault.mjs'),
                'export const x = 1;',
            );
            writeFileSync(
                join(dir, 'syncOn.mjs'),
                'export default { name: "evt", execute: (...args) => args.join(":") };',
            );
            writeFileSync(
                join(dir, 'asyncOncePrepend.mjs'),
                'export default { name: "evtOnce", isOnce: true, isPrepend: true, execute: async (...args) => args.join(",") };',
            );
            writeFileSync(
                join(dir, 'onlyOnce.mjs'),
                'export default { name: "evtOnceOnly", isOnce: true, execute: () => undefined };',
            );
            writeFileSync(
                join(dir, 'onlyPrepend.mjs'),
                'export default { name: "evtPrepend", isPrepend: true, execute: () => undefined };',
            );

            const emitter = new EventEmitter();
            const onSpy = vi.spyOn(emitter, 'on');
            const onceSpy = vi.spyOn(emitter, 'once');
            const prependSpy = vi.spyOn(emitter, 'prependListener');
            const prependOnceSpy = vi.spyOn(emitter, 'prependOnceListener');

            await loadEventHandlers(dir, emitter, {
                listenerPrependedArgs: ['CTX'],
                isFileConcurrent: false,
            });

            expect(onSpy).toHaveBeenCalledWith('evt', expect.any(Function));
            expect(onceSpy).toHaveBeenCalledWith(
                'evtOnceOnly',
                expect.any(Function),
            );
            expect(prependSpy).toHaveBeenCalledWith(
                'evtPrepend',
                expect.any(Function),
            );
            expect(prependOnceSpy).toHaveBeenCalledWith(
                'evtOnce',
                expect.any(Function),
            );

            const syncFn = emitter.listeners('evt')[0] as (
                ...a: unknown[]
            ) => unknown;
            expect(syncFn('A')).toBe('CTX:A');

            const asyncFn = emitter.listeners('evtOnce')[0] as (
                ...a: unknown[]
            ) => Promise<unknown>;
            await expect(asyncFn('B')).resolves.toBe('CTX,B');
        });

        it('passes emitted arguments directly when no prepended args are configured and supports override', async () => {
            const dir = createTempDir('quaver-events-noprepend-');
            writeFileSync(
                join(dir, 'simple.mjs'),
                'export default { name: "ping", execute: (val) => val + 1 };',
            );
            const emitter = new EventEmitter();
            await loadEventHandlers(dir, emitter);
            const listener = emitter.listeners('ping')[0] as (v: number) => number;
            expect(listener(41)).toBe(42);

            const override = vi.fn(async () => undefined);
            await loadEventHandlers(dir, emitter, undefined, override);
            expect(override).toHaveBeenCalledTimes(1);
        });
    });
});
