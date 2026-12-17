import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loggerMock, testSettings } from '../../../../vitest.setup';

const fsMock = vi.hoisted(() => ({
    readFile: vi.fn(),
    writeFile: vi.fn(),
    rename: vi.fn(),
    unlink: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
    readFile: fsMock.readFile,
    writeFile: fsMock.writeFile,
    rename: fsMock.rename,
    unlink: fsMock.unlink,
}));

describe('PlayerStateManager', () => {
    beforeEach(() => {
        fsMock.readFile.mockReset();
        fsMock.writeFile.mockReset().mockResolvedValue(undefined);
        fsMock.rename.mockReset().mockResolvedValue(undefined);
        fsMock.unlink.mockReset().mockResolvedValue(undefined);
        testSettings.sessionRecovery.maxAge = 3600;
        testSettings.sessionRecovery.maxAttempts = 2;
    });

    it('reads valid state JSON and handles ENOENT or corrupt payloads gracefully', async () => {
        const { PlayerStateManager } = await import('../PlayerStateManager');
        const manager = new PlayerStateManager();

        fsMock.readFile.mockResolvedValueOnce(
            JSON.stringify({ savedAt: 123, attempts: 0 }),
        );
        expect(await manager.read()).toEqual({ savedAt: 123, attempts: 0 });
        expect(fsMock.readFile).toHaveBeenCalledWith('states.json', 'utf8');

        const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        fsMock.readFile.mockRejectedValueOnce(enoent);
        expect(await manager.read()).toEqual({});
        expect(loggerMock.error).not.toHaveBeenCalled();

        fsMock.readFile.mockResolvedValueOnce('{invalid-json');
        expect(await manager.read()).toEqual({});
        expect(loggerMock.error).toHaveBeenCalledTimes(1);
    });

    it('saves atomically via temp file + rename, preserves snapshot on failure, ignores ENOENT on delete, and logs non-ENOENT fs failures', async () => {
        const { PlayerStateManager } = await import('../PlayerStateManager');
        const manager = new PlayerStateManager();

        const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        fsMock.unlink.mockRejectedValueOnce(enoent);
        await manager.delete();
        expect(loggerMock.error).not.toHaveBeenCalled();

        fsMock.unlink.mockRejectedValueOnce(
            Object.assign(new Error('EACCES'), { code: 'EACCES' }),
        );
        await manager.delete();
        expect(loggerMock.error).toHaveBeenCalledTimes(1);

        fsMock.unlink.mockResolvedValue(undefined);
        await manager.save({ savedAt: 400, attempts: 0 });
        expect(fsMock.writeFile).toHaveBeenCalledTimes(1);
        const writtenTmpPath = fsMock.writeFile.mock.calls[0][0] as string;
        expect(writtenTmpPath).toMatch(/^states\.json\.tmp\./);
        expect(fsMock.writeFile.mock.calls[0][1]).toBe(
            JSON.stringify({ savedAt: 400, attempts: 0 }, null, 4),
        );
        expect(fsMock.rename).toHaveBeenCalledWith(writtenTmpPath, 'states.json');

        fsMock.unlink.mockClear();
        fsMock.writeFile.mockRejectedValueOnce(new Error('ENOSPC'));
        await expect(
            manager.save({ savedAt: 500, attempts: 1 }),
        ).rejects.toThrow('ENOSPC');
        expect(fsMock.unlink).not.toHaveBeenCalledWith('states.json');
        expect(fsMock.unlink).toHaveBeenCalledWith(
            expect.stringMatching(/^states\.json\.tmp\./),
        );
        expect(loggerMock.error).toHaveBeenCalledTimes(2);
    });

    it('evaluates shouldRestore against maxAge and maxAttempts limits', async () => {
        const { PlayerStateManager } = await import('../PlayerStateManager');
        const manager = new PlayerStateManager();
        const now = Date.now();

        expect(manager.shouldRestore({ savedAt: now - 1000, attempts: 1 })).toBe(
            true,
        );

        expect(
            manager.shouldRestore({ savedAt: now - 4000 * 1000, attempts: 0 }),
        ).toBe(false);
        expect(loggerMock.warn).toHaveBeenCalledWith(
            'Saved player states are too old and will not be restored.',
        );

        expect(manager.shouldRestore({ savedAt: now, attempts: 2 })).toBe(false);
        expect(loggerMock.warn).toHaveBeenCalledWith(
            'Maximum session recovery attempts reached.',
        );
    });
});
