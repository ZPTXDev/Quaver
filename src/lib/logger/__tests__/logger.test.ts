import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultTestSettings } from '../../../../vitest.setup';

const loggerTestMocks = vi.hoisted(() => ({
    addColors: vi.fn(),
    createLogger: vi.fn((cfg) => ({ config: cfg })),
    lokiConstructor: vi.fn(function (this: any, opts: any) {
        this.opts = opts;
    }),
    consoleCtor: vi.fn(function (this: any, opts: any) {
        this.opts = opts;
    }),
    fileCtor: vi.fn(function (this: any, opts: any) {
        this.opts = opts;
    }),
    colorize: vi.fn(() => ({
        colorize: vi.fn((color: string, value: string) => `[${color}:${value}]`),
    })),
    errors: vi.fn((opts: any) => ({ errors: opts })),
    timestamp: vi.fn(() => ({ timestamp: true })),
    json: vi.fn(() => ({ json: true })),
    printf: vi.fn((fn: any) => ({ printf: fn })),
    combine: vi.fn((...items: any[]) => items),
}));

describe('logger module', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.doUnmock('#src/lib/logger');
        vi.clearAllMocks();

        const formatMock = Object.assign(
            vi.fn((fn: any) => () => fn),
            {
                colorize: loggerTestMocks.colorize,
                errors: loggerTestMocks.errors,
                timestamp: loggerTestMocks.timestamp,
                json: loggerTestMocks.json,
                printf: loggerTestMocks.printf,
                combine: loggerTestMocks.combine,
            },
        );

        vi.doMock('winston', () => ({
            addColors: loggerTestMocks.addColors,
            createLogger: loggerTestMocks.createLogger,
            format: formatMock,
            transports: {
                Console: loggerTestMocks.consoleCtor,
                File: loggerTestMocks.fileCtor,
            },
        }));
        vi.doMock('winston-loki', () => ({
            default: loggerTestMocks.lokiConstructor,
        }));
    });

    it('configures default colors, console/file transports, and formatters without Loki when disabled', async () => {
        const s = createDefaultTestSettings();
        delete s.grafanaLogging;
        vi.doMock('#src/lib/util/settings', () => ({ settings: s }));

        const mod = await import('#src/lib/logger');
        expect(mod.logger).toBeDefined();
        expect(loggerTestMocks.addColors).toHaveBeenCalledWith(
            expect.objectContaining({
                verbose: expect.any(String),
                info: expect.any(String),
                warn: expect.any(String),
                error: expect.any(String),
            }),
        );
        expect(loggerTestMocks.fileCtor).toHaveBeenCalledWith({
            filename: 'logs/error.log',
            level: 'error',
        });
        expect(loggerTestMocks.fileCtor).toHaveBeenCalledWith({
            filename: 'logs/log.log',
        });
        expect(loggerTestMocks.lokiConstructor).not.toHaveBeenCalled();

        const cfg = loggerTestMocks.createLogger.mock.calls[0][0];
        expect(cfg.transports).toHaveLength(3);

        const defaultLabelTransform = cfg.format[0];
        expect(
            defaultLabelTransform({ level: 'info', message: 'hi' }),
        ).toEqual(expect.objectContaining({ label: 'Quaver' }));
        expect(
            defaultLabelTransform({
                level: 'info',
                message: 'hi',
                label: 'Custom',
            }),
        ).toEqual(expect.objectContaining({ label: 'Custom' }));

        const rootPrintf = cfg.format[3].printf;
        expect(
            rootPrintf({
                timestamp: 'T',
                label: 'Quaver',
                level: 'info',
                message: 'ok',
            }),
        ).toBe('T [Quaver] INFO: ok');

        const consoleOpts = loggerTestMocks.consoleCtor.mock.calls[0][0];
        const colorTransform = consoleOpts.format[0];
        const formatted = colorTransform({
            timestamp: 'T',
            label: 'Quaver',
            level: 'warn',
            message: 'careful',
        });
        expect(formatted.timestamp).toBe('[meaningless:T]');
        expect(formatted.label).toBe('[meaningless:Quaver]');
        expect(formatted.message).toBe('[warnMsg:careful]');
        expect(formatted.level).toBe(' WARN ');

        const consolePrintf = consoleOpts.format[4].printf;
        expect(consolePrintf(formatted)).toBe(
            '[meaningless:T]  WARN  [meaningless:Quaver] [warnMsg:careful]',
        );
    });

    it('adds LokiTransport when grafanaLogging is configured and logs connection errors', async () => {
        const s = createDefaultTestSettings();
        s.grafanaLogging = {
            host: 'https://loki.example.com',
            appName: 'quaver-test',
            basicAuth: 'user:pass',
        };
        vi.doMock('#src/lib/util/settings', () => ({ settings: s }));

        await import('#src/lib/logger');
        expect(loggerTestMocks.lokiConstructor).toHaveBeenCalledWith(
            expect.objectContaining({
                host: 'https://loki.example.com',
                labels: { app: 'quaver-test' },
                basicAuth: 'user:pass',
                json: true,
                replaceTimestamp: true,
            }),
        );
        const cfg = loggerTestMocks.createLogger.mock.calls[0][0];
        expect(cfg.transports).toHaveLength(4);

        const errSpy = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const lokiOpts = loggerTestMocks.lokiConstructor.mock.calls[0][0];
        const connErr = new Error('loki down');
        lokiOpts.onConnectionError(connErr);
        expect(errSpy).toHaveBeenCalledWith(connErr);
        errSpy.mockRestore();
    });
});
