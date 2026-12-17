import { isSecureOrLoopbackMultiInstanceUrl } from '#src/lib/multiInstance/url';
import type { ColorResolvable, Snowflake } from 'discord.js';
import { resolveColor } from 'discord.js';
import { z } from 'zod';

const placeholderCheck = (val: string): boolean =>
    !val.toLowerCase().includes('paste');

const snowflakeSchema = z
    .string()
    .regex(/^\d{17,20}$/, 'Must be a valid Discord snowflake ID');

const colorResolvableSchema = z.string().refine(
    (value): boolean => {
        try {
            resolveColor(value as ColorResolvable);
            return true;
        } catch {
            return false;
        }
    },
    { message: 'Invalid Discord color value' },
);

const genericPremiumFeatureSchema = z.object({
    enabled: z.boolean().default(false),
    whitelist: z.boolean().default(false),
    premium: z.boolean().default(false),
});

const emojiSchema = (
    fallback: string,
): z.ZodDefault<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>> =>
    z
        .string()
        .transform((val): string => val || fallback)
        .default(fallback);

export const SettingsSchema = z.object({
    token: z
        .string()
        .min(1, 'Discord token is required')
        .refine(placeholderCheck, {
            message: 'You must replace the default token placeholder',
        }),
    applicationId: snowflakeSchema.refine(placeholderCheck, {
        message: 'You must replace the default applicationId placeholder',
    }) as z.ZodType<Snowflake>,
    clientSecret: z
        .string()
        .min(1, 'Client secret is required')
        .refine(placeholderCheck, {
            message: 'You must replace the default clientSecret placeholder',
        }),
    colors: z.object({
        success: colorResolvableSchema as z.ZodType<ColorResolvable>,
        neutral: colorResolvableSchema as z.ZodType<ColorResolvable>,
        warning: colorResolvableSchema as z.ZodType<ColorResolvable>,
        error: colorResolvableSchema as z.ZodType<ColorResolvable>,
    }),
    emojis: z
        .object({
            quavermusic: z.string().default(''),
            youtube: z.string().default(''),
            deezer: z.string().default(''),
            spotify: z.string().default(''),
            soundcloud: z.string().default(''),
            applemusic: z.string().default(''),
            http: z.string().default(''),
            yandexmusic: z.string().default(''),
            'flowery-tts': z.string().default(''),
            vkmusic: z.string().default(''),
            tidal: z.string().default(''),
            pause: emojiSchema('⏸️'),
            resume: emojiSchema('▶️'),
            skip: emojiSchema('⏭️'),
            stop: emojiSchema('⏹️'),
            loop: emojiSchema('🔁'),
            loop_song: emojiSchema('🔂'),
            shuffle: emojiSchema('🔀'),
            left: emojiSchema('⬅️'),
            right: emojiSchema('➡️'),
            link: emojiSchema('🔗'),
            support: emojiSchema('💬'),
            documentation: emojiSchema('📖'),
            sponsor: emojiSchema('💖'),
            website: emojiSchema('🌐'),
            live: emojiSchema('🔴'),
            bassboost: emojiSchema('🅱️'),
            nightcore: emojiSchema('🇳'),
        })
        .default({
            quavermusic: '',
            youtube: '',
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
        }),
    status: z.object({
        presence: z.enum(['online', 'idle', 'dnd', 'invisible']),
        activityType: z.enum([
            'Playing',
            'Streaming',
            'Listening',
            'Watching',
            'Competing',
        ]),
        name: z.string(),
        url: z.url().optional().or(z.literal('')),
        showVersion: z.boolean().default(true),
    }),
    defaultLocaleCode: z.string().default('en'),
    developerMode: z.boolean().default(false),
    disableAd: z.boolean().default(false),
    supportServer: z.url().optional(),
    premiumEnabled: z.boolean().default(false),
    managers: z
        .array(snowflakeSchema as z.ZodType<Snowflake>)
        .nonempty('At least one manager ID is required'),
    grafanaLogging: z
        .object({
            host: z.url(),
            appName: z.string(),
            basicAuth: z.string(),
        })
        .optional(),
    database: z.object({
        protocol: z.literal('sqlite'),
        path: z.string().default('database.sqlite'),
    }),
    // Support both legacy single-node and multi-node configurations
    lavalink: z.union([
        // Legacy single node (no region required)
        z.object({
            host: z.string().min(1, 'Host must not be empty'),
            port: z.number().int().min(1).max(65535, 'Port must be between 1 and 65535'),
            password: z.string(),
            secure: z.boolean().default(false),
            reconnect: z
                .object({
                    delay: z.number().default(3000),
                    tries: z.number().default(5),
                })
                .optional(),
        }).strict(),
        // New multi-node configuration
        z.object({
            nodes: z
                .array(
                    z.object({
                        host: z.string().min(1, 'Host must not be empty'),
                        port: z.number().int().min(1).max(65535, 'Port must be between 1 and 65535'),
                        password: z.string(),
                        secure: z.boolean().default(false),
                        // Discord voice region identifier matching client.fetchVoiceRegions()
                        // e.g., 'singapore', 'us-east', 'japan', etc.
                        region: z.string(),
                        reconnect: z
                            .object({
                                delay: z.number().default(3000),
                                tries: z.number().default(5),
                            })
                            .optional(),
                    }),
                )
                .min(1, 'At least one Lavalink node is required')
                .refine(
                    (nodes): boolean => {
                        // Validate unique host:port combinations
                        const endpoints = nodes.map((n): string => `${n.host}:${n.port}`);
                        const uniqueEndpoints = new Set(endpoints);
                        return endpoints.length === uniqueEndpoints.size;
                    },
                    {
                        message: 'Each node must have a unique host:port combination',
                    },
                ),
        }).strict(),
    ]),
    features: z.object({
        autolyrics: genericPremiumFeatureSchema,
        autoplay: genericPremiumFeatureSchema.extend({
            provider: z.enum(['listenbrainz', 'lastfm']).default('listenbrainz'),
            listenbrainzToken: z.string().optional(),
            lastfmApiKey: z.string().optional(),
        }),
        stay: genericPremiumFeatureSchema,
        smartqueue: genericPremiumFeatureSchema,
        web: z.object({
            enabled: z.boolean().default(false),
            port: z.number().int().default(3000),
            allowedOrigins: z.array(z.string()).default(['http://localhost']),
            encryptionKey: z
                .string()
                .refine(
                    (val): boolean => val.trim().length >= 32,
                    'Encryption key must be at least 32 characters',
                )
                .refine(
                    (val): boolean =>
                        val.trim() !== 'Type an encryption key here',
                    {
                        message:
                            'You must replace the default encryptionKey placeholder with a secure random key.',
                    },
                )
                .optional(),
            apiSecret: z
                .string()
                .refine(
                    (val): boolean => val.trim().length >= 32,
                    'API secret must be at least 32 characters',
                )
                .refine(
                    (val): boolean =>
                        val.trim() !== 'Type a secure random string here',
                    {
                        message:
                            'You must replace the default apiSecret placeholder with a secure random string.',
                    },
                )
                .optional(),
            https: z
                .object({
                    enabled: z.boolean().default(false),
                    key: z.string().default('key.pem'),
                    cert: z.string().default('cert.pem'),
                })
                .optional(),
            dashboardURL: z.url().optional(),
        }),
    }),
    updater: z
        .object({
            user: z.string().default('ZPTXDev'),
            repo: z.string().default('Quaver'),
            token: z.string().optional(),
            channel: z
                .enum(['none', 'stable', 'staging', 'next'])
                .default('none'),
            install: z.boolean().default(false),
            restartStrategy: z
                .enum(['none', 'immediate', 'track', 'queue'])
                .default('none'),
        })
        .optional(),
    sessionRecovery: z
        .object({
            enabled: z.boolean().default(false),
            maxAge: z.number().default(86400),
            maxAttempts: z.number().default(1),
        })
        .optional(),
    connectionHealth: z.object({
        gateway: z.object({
            unstablePingThresholdMs: z.number().int().positive().default(500),
            unstableReconnectThreshold: z
                .number()
                .int()
                .nonnegative()
                .default(5),
            sampleIntervalSeconds: z.number().int().positive().default(10),
            sampleWindowSize: z.number().int().positive().default(20),
        }),
        media: z.object({
            checkIntervalSeconds: z.number().int().positive().default(60),
            unstableLatencyMs: z.number().int().positive().default(2000),
            consecutiveFailureThreshold: z.number().int().positive().default(3),
            checkTimeoutMs: z.number().int().positive().default(2000),
        }),
    }),
    regionAffinity: z.object({
        enabled: z.boolean().default(true),
        maxPingMs: z.number().int().positive().default(50),
        refreshSeconds: z.number().int().positive().default(30),
        // 5 minutes
        staleAfterMs: z.number().int().positive().default(5 * 60 * 1000),
        // Exploration rate: probability (0-1) of trying a node without affinity data
        // to build up data for new regions/nodes (epsilon-greedy strategy)
        explorationRate: z.number().min(0).max(1).default(0.15),
    }).optional().default({
        enabled: true,
        maxPingMs: 50,
        refreshSeconds: 30,
        staleAfterMs: 5 * 60 * 1000,
        explorationRate: 0.15,
    }),
    ads: z
        .object({
            enabled: z.boolean().default(false),
            urls: z.array(z.url()).default([]),
            intervalMinutes: z.number().int().min(1).default(60),
        })
        .optional(),
    multiInstance: z
        .object({
            enabled: z.boolean().default(false),
            role: z.enum(['main', 'secondary']).default('main'),
            id: z
                .string()
                .min(1, 'Instance ID must not be empty')
                .regex(
                    /^[a-zA-Z0-9_-]+$/,
                    'Instance ID may only contain letters, numbers, hyphens, and underscores',
                )
                .optional(),
            secret: z.string().optional(),
            // Remote secondary workers must connect to the main coordinator using an
            // origin-only https:// URL (no path/query/hash) so the shared secret is
            // never transmitted in plaintext and the Socket.IO namespace is preserved.
            // Plaintext http:// is only permitted for loopback hosts (localhost, 127.0.0.1, [::1]).
            mainUrl: z.url().optional(),
            namespace: z
                .string()
                .startsWith('/', 'Namespace must start with /')
                .refine(
                    (val): boolean => val !== '/',
                    'Namespace must not be "/" (reserved for web integration)',
                )
                .default('/multi-instance'),
            requestTimeoutMs: z.number().int().positive().default(15000),
        })
        .optional(),
}).superRefine((data, ctx): void => {
    const mi = data.multiInstance;
    if (!mi?.enabled) return;
    if (!mi.secret || mi.secret.trim().length < 32) {
        ctx.addIssue({
            code: 'custom',
            path: ['multiInstance', 'secret'],
            message: 'Multi-instance secret must be at least 32 characters',
        });
    } else if (mi.secret.trim() === 'Type a secure random string here') {
        ctx.addIssue({
            code: 'custom',
            path: ['multiInstance', 'secret'],
            message:
                'You must replace the default multi-instance secret placeholder with a secure random string.',
        });
    }
    if (mi.role === 'main' && !data.features.web.enabled) {
        ctx.addIssue({
            code: 'custom',
            path: ['features', 'web', 'enabled'],
            message:
                'Web integration must be enabled when running as a multi-instance main coordinator.',
        });
    }
    if (mi.role === 'secondary') {
        if (!mi.mainUrl) {
            ctx.addIssue({
                code: 'custom',
                path: ['multiInstance', 'mainUrl'],
                message:
                    'mainUrl is required when running as a multi-instance secondary worker.',
            });
        } else if (!isSecureOrLoopbackMultiInstanceUrl(mi.mainUrl)) {
            ctx.addIssue({
                code: 'custom',
                path: ['multiInstance', 'mainUrl'],
                message:
                    'Remote secondary workers must use an origin-only https:// mainUrl with no path, query, or fragment (http:// is only allowed for localhost/127.0.0.1/[::1]).',
            });
        }
        if (!mi.id) {
            ctx.addIssue({
                code: 'custom',
                path: ['multiInstance', 'id'],
                message:
                    'An explicit instance ID is required when running as a multi-instance secondary worker.',
            });
        } else if (mi.id === 'main') {
            ctx.addIssue({
                code: 'custom',
                path: ['multiInstance', 'id'],
                message: 'Secondary instance ID must not be "main".',
            });
        }
    }
});

export type Settings = z.infer<typeof SettingsSchema>;
