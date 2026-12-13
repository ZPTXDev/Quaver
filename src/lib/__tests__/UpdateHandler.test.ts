import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { startup } from '#src/lib/state';
import { Collection } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as utilModule from '#src/lib/util';
import { createDefaultTestSettings } from '../../../vitest.setup';

const mockedState = vi.hoisted(() => ({
    version: {
        version: '8.0.0',
        official: true,
    } as any,
    settings: null as any,
    rm: vi.fn(),
    writeFile: vi.fn(),
    extractAllTo: vi.fn(),
    admZipInstances: [] as any[],
}));

vi.mock('node:fs/promises', () => ({
    rm: mockedState.rm,
    writeFile: mockedState.writeFile,
}));

vi.mock('adm-zip', () => ({
    default: vi.fn(function (this: any, buf: Buffer) {
        this.buf = buf;
        this.extractAllTo = mockedState.extractAllTo;
        mockedState.admZipInstances.push(this);
    }),
}));

vi.mock('#src/lib/util', async (importOriginal) => {
    const actual = await importOriginal<typeof utilModule>();
    return {
        ...actual,
        get version() {
            return mockedState.version;
        },
        get settings() {
            return mockedState.settings;
        },
    };
});

describe('UpdateHandler', () => {
    beforeEach(() => {
        mockedState.settings = createDefaultTestSettings();
        mockedState.version = { version: '8.0.0', official: true };
        mockedState.rm.mockReset().mockResolvedValue(undefined);
        mockedState.writeFile.mockReset().mockResolvedValue(undefined);
        mockedState.extractAllTo.mockReset();
        mockedState.admZipInstances = [];

        data.guild = { get: vi.fn(async () => 'en') } as any;
        const col = new Collection<string, unknown>();
        col.set('en', {
            MUSIC: {
                PLAYER: {
                    RESTARTING: {
                        UPDATE: 'Restarting for update',
                        DEFAULT: 'Restarting',
                        CRASHED: 'Restarting after crash',
                        SESSION_RECOVERY_EXPLANATION: 'Session saved',
                        SESSION_RECOVERY_DISABLED: 'Session lost',
                        APOLOGY: 'Sorry',
                    },
                },
            },
        });
        setLocales(col);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        startup.started = false;
        data.guild = null as any;
    });

    function createClient(playersMap = new Map<string, any>()): any {
        return {
            music: {
                ws: { session: { id: 'sess-123' } },
                players: { cache: playersMap },
            },
            destroy: vi.fn(async () => undefined),
        };
    }

    it('initializes disabled on none or unofficial builds, and schedules checks when enabled on official builds', async () => {
        vi.useFakeTimers();
        const { UpdateHandler } = await import('../UpdateHandler');

        const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500 });
        vi.stubGlobal('fetch', fetchMock);

        const unofficialClient = createClient();
        mockedState.version = { version: '8.0.0-dev', official: false };
        mockedState.settings.updater.channel = 'stable';
        new UpdateHandler(unofficialClient);
        expect(fetchMock).not.toHaveBeenCalled();

        mockedState.version = { version: '8.0.0', official: true };
        mockedState.settings.updater = {
            user: 'ZPTXDev',
            repo: 'Quaver',
            token: 'pat-123',
            channel: 'next',
            install: false,
            restartStrategy: 'none',
        };
        new UpdateHandler(createClient());
        expect(fetchMock).toHaveBeenCalledWith(
            'https://api.github.com/repos/ZPTXDev/Quaver/releases',
            { headers: { Authorization: 'Bearer pat-123' } },
        );

        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('checks for updates, handles empty/non-ok responses, downloads zip, cleans folders, and restarts', async () => {
        const { UpdateHandler } = await import('../UpdateHandler');
        const exitSpy = vi
            .spyOn(process, 'exit')
            .mockImplementation((() => undefined) as any);

        const client = createClient();
        mockedState.settings.updater = {
            user: 'ZPTXDev',
            repo: 'Quaver',
            channel: 'next',
            install: true,
            restartStrategy: 'immediate',
        };

        const release = {
            tag_name: '8.1.0',
            target_commitish: 'next',
            assets: [
                {
                    name: 'quaver-release.zip',
                    browser_download_url: 'https://example.com/release.zip',
                },
            ],
        };

        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, json: async () => [] })
            .mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Err' })
            .mockResolvedValueOnce({ ok: true, json: async () => [] })
            .mockResolvedValueOnce({ ok: true, json: async () => [release] })
            .mockResolvedValueOnce({
                ok: true,
                arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 404,
                statusText: 'Not Found',
            })
            .mockResolvedValueOnce({
                ok: true,
                arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
            });
        vi.stubGlobal('fetch', fetchMock);

        mockedState.rm.mockRejectedValueOnce(new Error('permission denied'));

        const handler = new UpdateHandler(client);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        await handler.checkForUpdates();
        await handler.checkForUpdates();
        await handler.checkForUpdates();
        expect(mockedState.extractAllTo).toHaveBeenCalledTimes(1);

        await handler.installUpdate({ ...release, assets: [] } as any);
        expect(mockedState.extractAllTo).toHaveBeenCalledTimes(1);

        await handler.installUpdate(release as any);
        expect(mockedState.extractAllTo).toHaveBeenCalledTimes(1);

        await handler.installUpdate(release as any);
        expect(mockedState.rm).toHaveBeenCalledTimes(8);
        expect(mockedState.extractAllTo).toHaveBeenCalledWith('.', true);
        expect(handler.restartInProgress).toBe(true);
        expect(client.destroy).toHaveBeenCalledTimes(1);
        expect(exitSpy).toHaveBeenCalledTimes(1);
        exitSpy.mockRestore();
    });

    it('handles deferred track/queue restarts, timeout forcing, session recovery writes, and error.log generation', async () => {
        vi.useFakeTimers();
        const { UpdateHandler } = await import('../UpdateHandler');
        const exitSpy = vi
            .spyOn(process, 'exit')
            .mockImplementation((() => undefined) as any);

        const player: any = {
            restartReady: false,
            guild: { id: 'g-1', client: {} },
            toJSON: () => ({ version: 1, guildId: 'g-1' }),
            disconnect: vi.fn(async () => undefined),
            sendMessage: vi.fn(async () => undefined),
        };
        const client = createClient(new Map([['g-1', player]]));
        mockedState.settings.updater.channel = 'none';
        mockedState.settings.sessionRecovery.enabled = true;

        const handler = new UpdateHandler(client);
        await handler.restart('none');
        expect(client.destroy).not.toHaveBeenCalled();

        startup.started = true;
        await handler.restart('track', 'update');
        expect(handler.restartInProgress).toBe(true);
        await handler.restart('immediate', 'update');

        player.restartReady = true;
        await vi.advanceTimersByTimeAsync(10_000);

        expect(mockedState.writeFile).toHaveBeenCalledWith(
            'states.json',
            expect.stringContaining('sess-123'),
        );
        expect(client.destroy).toHaveBeenCalledTimes(1);
        expect(exitSpy).toHaveBeenCalledTimes(1);

        handler.restartInProgress = false;
        mockedState.settings.sessionRecovery.enabled = false;
        const fatalErr = new Error('fatal crash');
        await handler.restart('immediate', 'uncaughtException', fatalErr);
        expect(player.disconnect).toHaveBeenCalledTimes(1);
        expect(mockedState.writeFile).toHaveBeenCalledWith(
            'error.log',
            expect.stringContaining('fatal crash'),
        );

        handler.restartInProgress = false;
        mockedState.writeFile.mockRejectedValueOnce(new Error('disk full'));
        await handler.restart('immediate', 'unhandledRejection', {
            reason: 'object failure',
        } as any);
        expect(exitSpy).toHaveBeenCalledTimes(3);
        exitSpy.mockRestore();
    });
});
