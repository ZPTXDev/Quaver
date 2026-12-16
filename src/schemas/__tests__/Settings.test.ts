import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SettingsSchema } from '../Settings';

function createValidSettingsInput(): Record<string, any> {
    return {
        token: 'discord-bot-token-valid',
        applicationId: '123456789012345678',
        clientSecret: 'discord-client-secret-valid',
        colors: {
            success: 'DarkGreen',
            neutral: '#f39bff',
            warning: 'Orange',
            error: 'DarkRed',
        },
        status: {
            presence: 'online',
            activityType: 'Listening',
            name: 'music',
            url: '',
        },
        managers: ['223456789012345678'],
        database: {
            protocol: 'sqlite',
        },
        lavalink: {
            host: 'localhost',
            port: 2333,
            password: 'youshallnotpass',
        },
        features: {
            autolyrics: {},
            autoplay: {},
            stay: {},
            smartqueue: {},
            web: {},
        },
        connectionHealth: {
            gateway: {},
            media: {},
        },
    };
}

describe('SettingsSchema', () => {
    it('parses minimal single-node configuration and hydrates defaults', () => {
        const parsed = SettingsSchema.parse(createValidSettingsInput());
        expect(parsed.defaultLocaleCode).toBe('en');
        expect(parsed.developerMode).toBe(false);
        expect(parsed.disableAd).toBe(false);
        expect(parsed.premiumEnabled).toBe(false);
        expect(parsed.status.showVersion).toBe(true);
        expect(parsed.database.path).toBe('database.sqlite');
        expect(parsed.emojis.pause).toBe('⏸️');
        expect(parsed.emojis.nightcore).toBe('🇳');
        expect(parsed.emojis.youtube).toBe('');
        expect(parsed.features.autoplay.provider).toBe('listenbrainz');
        expect(parsed.features.web.port).toBe(3000);
        expect(parsed.regionAffinity.enabled).toBe(true);
        expect(parsed.regionAffinity.explorationRate).toBe(0.15);
    });

    it('replaces empty action emoji strings with fallback emojis and keeps custom ones', () => {
        const input = createValidSettingsInput();
        input.emojis = {
            pause: '',
            resume: 'custom-resume',
        };
        const parsed = SettingsSchema.parse(input);
        expect(parsed.emojis.pause).toBe('⏸️');
        expect(parsed.emojis.resume).toBe('custom-resume');
        expect(parsed.emojis.stop).toBe('⏹️');
    });

    it('parses valid multi-node lavalink configuration with regions', () => {
        const input = createValidSettingsInput();
        input.lavalink = {
            nodes: [
                {
                    host: 'node1.example.com',
                    port: 2333,
                    password: 'pass1',
                    secure: true,
                    region: 'singapore',
                    reconnect: { delay: 1000, tries: 3 },
                },
                {
                    host: 'node2.example.com',
                    port: 2333,
                    password: 'pass2',
                    region: 'us-east',
                },
            ],
        };
        const parsed = SettingsSchema.parse(input);
        expect('nodes' in parsed.lavalink).toBe(true);
        if ('nodes' in parsed.lavalink) {
            expect(parsed.lavalink.nodes).toHaveLength(2);
            expect(parsed.lavalink.nodes[1].secure).toBe(false);
        }
    });

    it('rejects placeholder values and invalid core identifiers', () => {
        const placeholderToken = createValidSettingsInput();
        placeholderToken.token = 'Paste token here';
        expect(SettingsSchema.safeParse(placeholderToken).success).toBe(false);

        const emptyToken = createValidSettingsInput();
        emptyToken.token = '';
        expect(SettingsSchema.safeParse(emptyToken).success).toBe(false);

        const badSnowflake = createValidSettingsInput();
        badSnowflake.applicationId = 'not-a-snowflake';
        expect(SettingsSchema.safeParse(badSnowflake).success).toBe(false);

        const placeholderSecret = createValidSettingsInput();
        placeholderSecret.clientSecret = 'Paste client secret here';
        expect(SettingsSchema.safeParse(placeholderSecret).success).toBe(false);

        const emptyManagers = createValidSettingsInput();
        emptyManagers.managers = [];
        expect(SettingsSchema.safeParse(emptyManagers).success).toBe(false);
    });

    it('validates Discord colors and status URL rules', () => {
        const badColor = createValidSettingsInput();
        badColor.colors.success = 'NotARealDiscordColor';
        expect(SettingsSchema.safeParse(badColor).success).toBe(false);

        const validHexColor = createValidSettingsInput();
        validHexColor.colors.neutral = '#123abc';
        expect(SettingsSchema.safeParse(validHexColor).success).toBe(true);

        const validStatusUrl = createValidSettingsInput();
        validStatusUrl.status.url = 'https://twitch.tv/quaver';
        expect(SettingsSchema.safeParse(validStatusUrl).success).toBe(true);

        const invalidStatusUrl = createValidSettingsInput();
        invalidStatusUrl.status.url = 'not-a-url';
        expect(SettingsSchema.safeParse(invalidStatusUrl).success).toBe(false);
    });

    it('validates single-node and multi-node lavalink constraints strictly', () => {
        const badPort = createValidSettingsInput();
        badPort.lavalink.port = 70000;
        expect(SettingsSchema.safeParse(badPort).success).toBe(false);

        const emptyHost = createValidSettingsInput();
        emptyHost.lavalink.host = '';
        expect(SettingsSchema.safeParse(emptyHost).success).toBe(false);

        const extraSingleField = createValidSettingsInput();
        extraSingleField.lavalink.extra = true;
        expect(SettingsSchema.safeParse(extraSingleField).success).toBe(false);

        const emptyNodes = createValidSettingsInput();
        emptyNodes.lavalink = { nodes: [] };
        expect(SettingsSchema.safeParse(emptyNodes).success).toBe(false);

        const duplicateEndpoints = createValidSettingsInput();
        duplicateEndpoints.lavalink = {
            nodes: [
                {
                    host: 'same.host',
                    port: 2333,
                    password: 'a',
                    region: 'singapore',
                },
                {
                    host: 'same.host',
                    port: 2333,
                    password: 'b',
                    region: 'japan',
                },
            ],
        };
        const dupRes = SettingsSchema.safeParse(duplicateEndpoints);
        expect(dupRes.success).toBe(false);
    });

    it('validates web secrets, optional objects, regionAffinity, and ads bounds', () => {
        const shortKey = createValidSettingsInput();
        shortKey.features.web.encryptionKey = 'too-short';
        expect(SettingsSchema.safeParse(shortKey).success).toBe(false);

        const placeholderKey = createValidSettingsInput();
        placeholderKey.features.web.encryptionKey = 'Type an encryption key here';
        expect(SettingsSchema.safeParse(placeholderKey).success).toBe(false);

        const shortApiSecret = createValidSettingsInput();
        shortApiSecret.features.web.apiSecret = 'short';
        expect(SettingsSchema.safeParse(shortApiSecret).success).toBe(false);

        const placeholderApiSecret = createValidSettingsInput();
        placeholderApiSecret.features.web.apiSecret =
            'Type a secure random string here';
        expect(SettingsSchema.safeParse(placeholderApiSecret).success).toBe(
            false,
        );

        const validWeb = createValidSettingsInput();
        validWeb.features.web.encryptionKey = 'a'.repeat(32);
        validWeb.features.web.apiSecret = 'b'.repeat(32);
        validWeb.features.web.dashboardURL = 'https://dash.example.com';
        validWeb.grafanaLogging = {
            host: 'https://logs.example.com',
            appName: 'quaver',
            basicAuth: 'user:pass',
        };
        validWeb.updater = {
            channel: 'next',
            install: true,
            restartStrategy: 'track',
        };
        validWeb.sessionRecovery = {
            enabled: true,
            maxAge: 3600,
            maxAttempts: 2,
        };
        validWeb.ads = {
            enabled: true,
            urls: ['https://cdn.example.com/ad.mp3'],
            intervalMinutes: 30,
        };
        expect(SettingsSchema.safeParse(validWeb).success).toBe(true);

        const badExploration = createValidSettingsInput();
        badExploration.regionAffinity = { explorationRate: 1.5 };
        expect(SettingsSchema.safeParse(badExploration).success).toBe(false);

        const badAdInterval = createValidSettingsInput();
        badAdInterval.ads = { intervalMinutes: 0 };
        expect(SettingsSchema.safeParse(badAdInterval).success).toBe(false);
    });

    it('rejects unmodified settings.example.json and accepts it with placeholders replaced', () => {
        const examplePath = resolve(
            import.meta.dirname,
            '../../../settings.example.json',
        );
        const rawExample = JSON.parse(readFileSync(examplePath, 'utf8'));
        expect(SettingsSchema.safeParse(rawExample).success).toBe(false);

        rawExample.token = 'valid-token-value';
        rawExample.applicationId = '123456789012345678';
        rawExample.clientSecret = 'valid-client-secret';
        rawExample.managers = ['223456789012345678'];
        rawExample.features.web.encryptionKey = 'x'.repeat(32);
        rawExample.features.web.apiSecret = 'y'.repeat(32);
        expect(SettingsSchema.safeParse(rawExample).success).toBe(true);
    });

    it('validates multiInstance main, secondary, secret, and web integration constraints', () => {
        const mainValid = createValidSettingsInput();
        mainValid.features.web.enabled = true;
        mainValid.multiInstance = {
            enabled: true,
            role: 'main',
            id: 'main',
            secret: 's'.repeat(32),
            namespace: '/multi-instance',
        };
        expect(SettingsSchema.safeParse(mainValid).success).toBe(true);

        const mainNoWeb = createValidSettingsInput();
        mainNoWeb.features.web.enabled = false;
        mainNoWeb.multiInstance = {
            enabled: true,
            role: 'main',
            secret: 's'.repeat(32),
        };
        expect(SettingsSchema.safeParse(mainNoWeb).success).toBe(false);

        const secValid = createValidSettingsInput();
        secValid.features.web.enabled = false;
        secValid.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'instance-2',
            secret: 's'.repeat(32),
            mainUrl: 'http://localhost:3000',
        };
        expect(SettingsSchema.safeParse(secValid).success).toBe(true);

        const secNoUrl = createValidSettingsInput();
        secNoUrl.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'instance-2',
            secret: 's'.repeat(32),
        };
        expect(SettingsSchema.safeParse(secNoUrl).success).toBe(false);

        const placeholderSecret = createValidSettingsInput();
        placeholderSecret.features.web.enabled = true;
        placeholderSecret.multiInstance = {
            enabled: true,
            role: 'main',
            secret: 'Type a secure random string here',
        };
        expect(SettingsSchema.safeParse(placeholderSecret).success).toBe(false);

        const shortSecret = createValidSettingsInput();
        shortSecret.features.web.enabled = true;
        shortSecret.multiInstance = {
            enabled: true,
            role: 'main',
            secret: 'too-short',
        };
        expect(SettingsSchema.safeParse(shortSecret).success).toBe(false);

        const badNamespace = createValidSettingsInput();
        badNamespace.features.web.enabled = true;
        badNamespace.multiInstance = {
            enabled: true,
            role: 'main',
            secret: 's'.repeat(32),
            namespace: 'no-leading-slash',
        };
        expect(SettingsSchema.safeParse(badNamespace).success).toBe(false);

        const rootNamespace = createValidSettingsInput();
        rootNamespace.features.web.enabled = true;
        rootNamespace.multiInstance = {
            enabled: true,
            role: 'main',
            secret: 's'.repeat(32),
            namespace: '/',
        };
        expect(SettingsSchema.safeParse(rootNamespace).success).toBe(false);

        const secMissingId = createValidSettingsInput();
        secMissingId.multiInstance = {
            enabled: true,
            role: 'secondary',
            secret: 's'.repeat(32),
            mainUrl: 'http://localhost:3000',
        };
        expect(SettingsSchema.safeParse(secMissingId).success).toBe(false);

        const secMainId = createValidSettingsInput();
        secMainId.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'main',
            secret: 's'.repeat(32),
            mainUrl: 'http://localhost:3000',
        };
        expect(SettingsSchema.safeParse(secMainId).success).toBe(false);

        const unsafeId = createValidSettingsInput();
        unsafeId.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'a.b',
            secret: 's'.repeat(32),
            mainUrl: 'http://localhost:3000',
        };
        expect(SettingsSchema.safeParse(unsafeId).success).toBe(false);

        const remoteHttpUrl = createValidSettingsInput();
        remoteHttpUrl.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'instance-2',
            secret: 's'.repeat(32),
            mainUrl: 'http://coordinator.example.com:3000',
        };
        expect(SettingsSchema.safeParse(remoteHttpUrl).success).toBe(false);

        const remoteHttpsUrl = createValidSettingsInput();
        remoteHttpsUrl.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'instance-2',
            secret: 's'.repeat(32),
            mainUrl: 'https://coordinator.example.com:3000',
        };
        expect(SettingsSchema.safeParse(remoteHttpsUrl).success).toBe(true);

        const loopbackIpv4 = createValidSettingsInput();
        loopbackIpv4.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'instance-2',
            secret: 's'.repeat(32),
            mainUrl: 'http://127.0.0.1:3000',
        };
        expect(SettingsSchema.safeParse(loopbackIpv4).success).toBe(true);

        const trailingSlashHttps = createValidSettingsInput();
        trailingSlashHttps.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'instance-2',
            secret: 's'.repeat(32),
            mainUrl: 'https://coordinator.example.com:3000/',
        };
        expect(SettingsSchema.safeParse(trailingSlashHttps).success).toBe(true);

        const pathPrefixedHttps = createValidSettingsInput();
        pathPrefixedHttps.multiInstance = {
            enabled: true,
            role: 'secondary',
            id: 'instance-2',
            secret: 's'.repeat(32),
            mainUrl: 'https://coordinator.example.com/prefix',
        };
        expect(SettingsSchema.safeParse(pathPrefixedHttps).success).toBe(false);
    });
});
