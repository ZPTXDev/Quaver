import { type Settings, SettingsSchema } from '#src/schemas';
import { beforeEach, vi } from 'vitest';

export function createDefaultTestSettings(): Settings {
    return SettingsSchema.parse({
        token: 'test-discord-bot-token',
        applicationId: '100000000000000001',
        clientSecret: 'test-discord-client-secret',
        colors: {
            success: 'DarkGreen',
            neutral: '#f39bff',
            warning: 'Orange',
            error: 'DarkRed',
        },
        emojis: {
            quavermusic: '<:quavermusic:1>',
            youtube: '<:youtube:2>',
            deezer: '',
            spotify: '',
            soundcloud: '',
            applemusic: '',
            http: '',
            yandexmusic: '',
            'flowery-tts': '',
            vkmusic: '',
            tidal: '',
            pause: '⏸️',
            resume: '▶️',
            skip: '⏭️',
            stop: '⏹️',
            loop: '🔁',
            loop_song: '🔂',
            shuffle: '🔀',
            left: '⬅️',
            right: '➡️',
            link: '🔗',
            support: '💬',
            documentation: '📖',
            sponsor: '💖',
            website: '🌐',
            live: '🔴',
            bassboost: '🅱️',
            nightcore: '🇳',
        },
        status: {
            presence: 'online',
            activityType: 'Listening',
            name: 'music',
            url: '',
            showVersion: true,
        },
        defaultLocaleCode: 'en',
        developerMode: false,
        disableAd: false,
        supportServer: 'https://discord.gg/test',
        premiumEnabled: false,
        managers: ['200000000000000001'],
        database: {
            protocol: 'sqlite',
            path: 'database.sqlite',
        },
        lavalink: {
            host: 'localhost',
            port: 2333,
            password: 'youshallnotpass',
            secure: false,
            reconnect: {
                delay: 3000,
                tries: 5,
            },
        },
        features: {
            autolyrics: {
                enabled: true,
                whitelist: false,
                premium: false,
            },
            autoplay: {
                enabled: true,
                whitelist: false,
                premium: false,
                provider: 'listenbrainz',
                listenbrainzToken: '',
                lastfmApiKey: '',
            },
            stay: {
                enabled: true,
                whitelist: false,
                premium: false,
            },
            smartqueue: {
                enabled: true,
                whitelist: false,
                premium: false,
            },
            web: {
                enabled: false,
                port: 3000,
                allowedOrigins: ['http://localhost'],
                encryptionKey: '0123456789abcdef0123456789abcdef',
                apiSecret: 'abcdef0123456789abcdef0123456789',
                https: {
                    enabled: false,
                    key: 'key.pem',
                    cert: 'cert.pem',
                },
                dashboardURL: 'https://example.com',
            },
        },
        updater: {
            user: 'ZPTXDev',
            repo: 'Quaver',
            channel: 'none',
            install: false,
            restartStrategy: 'none',
        },
        sessionRecovery: {
            enabled: true,
            maxAge: 86400,
            maxAttempts: 1,
        },
        connectionHealth: {
            gateway: {
                unstablePingThresholdMs: 500,
                unstableReconnectThreshold: 5,
                sampleIntervalSeconds: 10,
                sampleWindowSize: 20,
            },
            media: {
                checkIntervalSeconds: 60,
                unstableLatencyMs: 2000,
                consecutiveFailureThreshold: 3,
                checkTimeoutMs: 2000,
            },
        },
        regionAffinity: {
            enabled: true,
            maxPingMs: 50,
            refreshSeconds: 30,
            staleAfterMs: 300000,
            explorationRate: 0.15,
        },
        ads: {
            enabled: false,
            urls: [],
            intervalMinutes: 60,
        },
    });
}

export const testSettings: Settings = createDefaultTestSettings();

export function resetTestSettings(): void {
    for (const key of Object.keys(testSettings)) {
        delete (testSettings as Record<string, unknown>)[key];
    }
    Object.assign(testSettings, createDefaultTestSettings());
}

export const loggerMock = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    log: vi.fn(),
};

vi.mock('#src/lib/util/settings', () => ({
    settings: testSettings,
}));

vi.mock('#src/lib/logger', () => ({
    logger: loggerMock,
}));

beforeEach(() => {
    vi.clearAllMocks();
    resetTestSettings();
});
