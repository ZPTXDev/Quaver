import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockedDeps = vi.hoisted(() => ({
    getAbsoluteFileURL: vi.fn(),
    execSync: vi.fn(),
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
}));

describe('version module', () => {
    let tempDirs: string[] = [];

    beforeEach(() => {
        vi.resetModules();
        mockedDeps.getAbsoluteFileURL.mockReset();
        mockedDeps.execSync.mockReset();
        mockedDeps.existsSync.mockReset();
        mockedDeps.readFileSync.mockReset();

        vi.doMock('@zptxdev/zptx-lib', () => ({
            getAbsoluteFileURL: mockedDeps.getAbsoluteFileURL,
        }));
        vi.doMock('node:child_process', () => ({
            execSync: mockedDeps.execSync,
        }));
        vi.doMock('node:fs', () => ({
            existsSync: mockedDeps.existsSync,
            readFileSync: mockedDeps.readFileSync,
        }));
    });

    afterEach(() => {
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
        tempDirs = [];
    });

    it('loads embedded version.mjs and marks official true when version matches package.json', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'quaver-ver-'));
        tempDirs.push(dir);
        const versionFile = join(dir, 'version.mjs');
        writeFileSync(
            versionFile,
            'export const version = "8.0.0-test"; export const buildTime = "2026-01-01T00:00:00Z";',
        );

        mockedDeps.getAbsoluteFileURL.mockReturnValue(
            pathToFileURL(versionFile),
        );
        mockedDeps.existsSync.mockReturnValue(true);
        mockedDeps.readFileSync.mockReturnValue(
            JSON.stringify({ version: '8.0.0-test' }),
        );

        const mod = await import('../version');
        await mod.loadVersion();

        expect(mod.version).toEqual({
            version: '8.0.0-test',
            buildTime: '2026-01-01T00:00:00Z',
            official: true,
        });
    });

    it('marks official false when embedded version mismatches package.json', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'quaver-ver-'));
        tempDirs.push(dir);
        const versionFile = join(dir, 'version.mjs');
        writeFileSync(
            versionFile,
            'export const version = "8.0.0-old"; export const buildTime = "2026-01-01T00:00:00Z";',
        );

        mockedDeps.getAbsoluteFileURL.mockReturnValue(
            pathToFileURL(versionFile),
        );
        mockedDeps.existsSync.mockReturnValue(true);
        mockedDeps.readFileSync.mockReturnValue(
            JSON.stringify({ version: '8.0.0-new' }),
        );

        const mod = await import('../version');
        await mod.loadVersion();

        expect(mod.version?.official).toBe(false);
        expect(mod.version?.version).toBe('8.0.0-old');
    });

    it('builds clean git version string when inside a clean git repository', async () => {
        mockedDeps.getAbsoluteFileURL.mockReturnValue(
            new URL('file:///nonexistent/version.mjs'),
        );
        mockedDeps.existsSync.mockReturnValue(false);
        mockedDeps.readFileSync.mockReturnValue(
            JSON.stringify({ version: '8.1.0' }),
        );
        mockedDeps.execSync.mockImplementation((cmd: string) => {
            if (cmd.includes('is-inside-work-tree')) return 'true\n';
            if (cmd.includes('rev-parse --short HEAD')) return 'abc1234\n';
            if (cmd.includes('status --porcelain')) return '';
            return '';
        });

        const mod = await import('../version');
        await mod.loadVersion();

        expect(mod.version).toEqual({
            version: '8.1.0 (abc1234)',
            official: false,
            commit: 'abc1234',
            dirty: false,
        });
    });

    it('appends +dirty when git working tree is dirty', async () => {
        mockedDeps.getAbsoluteFileURL.mockReturnValue(
            new URL('file:///nonexistent/version.mjs'),
        );
        mockedDeps.existsSync.mockReturnValue(false);
        mockedDeps.readFileSync.mockReturnValue(
            JSON.stringify({ version: '8.1.0' }),
        );
        mockedDeps.execSync.mockImplementation((cmd: string) => {
            if (cmd.includes('is-inside-work-tree')) return 'true\n';
            if (cmd.includes('rev-parse --short HEAD')) return 'def5678\n';
            if (cmd.includes('status --porcelain')) return ' M src/main.ts\n';
            return '';
        });

        const mod = await import('../version');
        await mod.loadVersion();

        expect(mod.version).toEqual({
            version: '8.1.0 (def5678+dirty)',
            official: false,
            commit: 'def5678',
            dirty: true,
        });
    });

    it('falls back to 0.0.0 and nogit when package.json cannot be read and git fails', async () => {
        mockedDeps.getAbsoluteFileURL.mockReturnValue(
            new URL('file:///nonexistent/version.mjs'),
        );
        mockedDeps.existsSync.mockReturnValue(false);
        mockedDeps.readFileSync.mockImplementation(() => {
            throw new Error('ENOENT');
        });
        mockedDeps.execSync.mockImplementation(() => {
            throw new Error('git not found');
        });

        const mod = await import('../version');
        await mod.loadVersion();

        expect(mod.version).toEqual({
            version: '0.0.0 (nogit)',
            official: false,
        });
    });
});
