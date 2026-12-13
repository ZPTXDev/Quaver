import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultTestSettings } from '../../../../vitest.setup';

class ExitError extends Error {
    code: number | string | undefined;

    constructor(code?: number | string | null) {
        super(`process.exit(${code ?? 0})`);
        this.code = code ?? undefined;
    }
}

const fsMocks = vi.hoisted(() => ({
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
}));

describe('settings loader module', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.doUnmock('#src/lib/util/settings');
        fsMocks.existsSync.mockReset();
        fsMocks.readFileSync.mockReset();
        vi.doMock('node:fs', () => ({
            existsSync: fsMocks.existsSync,
            readFileSync: fsMocks.readFileSync,
        }));
    });

    it('exits with code 1 when settings.json does not exist', async () => {
        fsMocks.existsSync.mockReturnValue(false);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const exitSpy = vi
            .spyOn(process, 'exit')
            .mockImplementation((code?: number | string | null) => {
                throw new ExitError(code);
            });

        await expect(import('#src/lib/util/settings')).rejects.toThrow(
            'process.exit(1)',
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(errorSpy).toHaveBeenCalledWith(
            '- settings.json: File missing\n',
        );
        errorSpy.mockRestore();
        exitSpy.mockRestore();
    });

    it('exits with code 1 when settings.json contains invalid JSON', async () => {
        fsMocks.existsSync.mockReturnValue(true);
        fsMocks.readFileSync.mockReturnValue('{ invalid json');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const exitSpy = vi
            .spyOn(process, 'exit')
            .mockImplementation((code?: number | string | null) => {
                throw new ExitError(code);
            });

        await expect(import('#src/lib/util/settings')).rejects.toThrow(
            'process.exit(1)',
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('- settings.json: Invalid JSON ('),
        );
        errorSpy.mockRestore();
        exitSpy.mockRestore();
    });

    it('exits with code 1 when reading settings.json throws a non-Error value', async () => {
        fsMocks.existsSync.mockReturnValue(true);
        fsMocks.readFileSync.mockImplementation(() => {
            throw 'raw fs failure';
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const exitSpy = vi
            .spyOn(process, 'exit')
            .mockImplementation((code?: number | string | null) => {
                throw new ExitError(code);
            });

        await expect(import('#src/lib/util/settings')).rejects.toThrow(
            'process.exit(1)',
        );
        expect(errorSpy).toHaveBeenCalledWith(
            '- settings.json: Invalid JSON (raw fs failure)\n',
        );
        errorSpy.mockRestore();
        exitSpy.mockRestore();
    });

    it('logs nested property and array item validation errors and exits with code 1', async () => {
        fsMocks.existsSync.mockReturnValue(true);
        const invalid = createDefaultTestSettings() as any;
        invalid.applicationId = 'bad-id';
        invalid.managers = ['not-valid', '200000000000000001'];
        fsMocks.readFileSync.mockReturnValue(JSON.stringify(invalid));

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const exitSpy = vi
            .spyOn(process, 'exit')
            .mockImplementation((code?: number | string | null) => {
                throw new ExitError(code);
            });

        await expect(import('#src/lib/util/settings')).rejects.toThrow(
            'process.exit(1)',
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        const logged = errorSpy.mock.calls.flat().join('\n');
        expect(logged).toContain('applicationId');
        expect(logged).toContain('managers[0]');
        errorSpy.mockRestore();
        exitSpy.mockRestore();
    });

    it('logs root-level errors when rawData is not an object', async () => {
        fsMocks.existsSync.mockReturnValue(true);
        fsMocks.readFileSync.mockReturnValue('123');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const exitSpy = vi
            .spyOn(process, 'exit')
            .mockImplementation((code?: number | string | null) => {
                throw new ExitError(code);
            });

        await expect(import('#src/lib/util/settings')).rejects.toThrow(
            'process.exit(1)',
        );
        const logged = errorSpy.mock.calls.flat().join('\n');
        expect(logged).toContain('<root>');
        errorSpy.mockRestore();
        exitSpy.mockRestore();
    });

    it('exports parsed settings when settings.json is valid', async () => {
        fsMocks.existsSync.mockReturnValue(true);
        const valid = createDefaultTestSettings();
        fsMocks.readFileSync.mockReturnValue(JSON.stringify(valid));
        const exitSpy = vi.spyOn(process, 'exit');

        const mod = await import('#src/lib/util/settings');
        expect(exitSpy).not.toHaveBeenCalled();
        expect(mod.settings.applicationId).toBe(valid.applicationId);
        expect(mod.settings.lavalink).toEqual(valid.lavalink);
        exitSpy.mockRestore();
    });
});
