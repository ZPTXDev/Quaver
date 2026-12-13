import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { Collection } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import { PremiumSweepService } from '../PremiumSweepService';

const mainClientState = vi.hoisted(() => ({
    client: null as any,
}));

vi.mock('#src/main', () => ({
    get client() {
        return mainClientState.client;
    },
}));

describe('PremiumSweepService', () => {
    let store: Map<string, any>;

    beforeEach(() => {
        store = new Map<string, any>();
        data.guild = {
            get: vi.fn(async (_id, key) => store.get(key)),
            set: vi.fn(async (_id, key, val) => {
                store.set(key, val);
                return true;
            }),
        } as any;

        const col = new Collection<string, unknown>();
        col.set('en', {
            MUSIC: {
                SESSION_ENDED: {
                    FORCED: {
                        PREMIUM_EXPIRED: 'Premium ended',
                        WHITELIST_EXPIRED: 'Whitelist ended',
                    },
                },
                PLAYER: {
                    FEATURE_DISABLED: {
                        SMARTQUEUE: {
                            PREMIUM: 'SQ Premium ended',
                            WHITELIST: 'SQ Whitelist ended',
                        },
                    },
                    FEATURE_RESTORED: {
                        STAY: {
                            PREMIUM: 'Stay Premium restored',
                            WHITELIST: 'Stay Whitelist restored',
                        },
                        SMARTQUEUE: {
                            PREMIUM: 'SQ Premium restored',
                            WHITELIST: 'SQ Whitelist restored',
                        },
                    },
                },
            },
        });
        setLocales(col);
    });

    afterEach(() => {
        vi.useRealTimers();
        data.guild = null as any;
        mainClientState.client = null;
    });

    function createGuildObj(id = 'g-1', overrides: Record<string, any> = {}): any {
        return {
            id,
            client: { io: { to: vi.fn(() => ({ emit: vi.fn() })) } },
            channels: {
                cache: new Map<string, any>(),
                fetch: vi.fn(async () => null),
            },
            ...overrides,
        };
    }

    it('schedules boot and interval sweeps idempotently and clears timers on stop', () => {
        vi.useFakeTimers();
        const service = new PremiumSweepService();
        const sweepSpy = vi.spyOn(service, 'sweep').mockResolvedValue(undefined);

        service.start();
        service.start();
        expect(sweepSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(10 * 1000);
        expect(sweepSpy).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(15 * 60 * 1000);
        expect(sweepSpy).toHaveBeenCalledTimes(2);

        service.stop();
        vi.advanceTimersByTime(30 * 60 * 1000);
        expect(sweepSpy).toHaveBeenCalledTimes(2);
    });

    it('handles expired stay (empty vs active humans vs channel fetch fail), autoplay, and smartqueue in sweep', async () => {
        testSettings.features.stay.whitelist = true;
        testSettings.features.autoplay.whitelist = true;
        testSettings.features.smartqueue.whitelist = true;
        testSettings.premiumEnabled = true;
        testSettings.features.stay.premium = true;
        testSettings.features.smartqueue.premium = false;

        store.set('settings.stay.enabled', true);

        const guildEmpty = createGuildObj('g-empty');
        guildEmpty.channels.fetch.mockResolvedValueOnce({
            isVoiceBased: () => true,
            members: [{ user: { bot: true } }],
        });
        const playerEmpty: any = {
            guild: guildEmpty,
            voice: { channelId: 'vc-1' },
            sendMessage: vi.fn(async () => undefined),
            disconnect: vi.fn(async () => undefined),
            memory: { isAutoplayActive: true, alternate: true },
        };

        const guildHumans = createGuildObj('g-humans');
        guildHumans.channels.cache.set('vc-2', {
            isVoiceBased: () => true,
            members: [{ user: { bot: false } }],
        });
        const playerHumans: any = {
            guild: guildHumans,
            voice: { channelId: 'vc-2' },
            sendMessage: vi.fn(async () => undefined),
            disconnect: vi.fn(async () => undefined),
            setAlternate: vi.fn(async () => undefined),
            memory: {
                isAutoplayActive: true,
                autoplayQueue: ['x'],
                autoplayHistory: ['y'],
                autoplayFailureCount: 2,
                alternate: true,
            },
        };

        const guildFetchErr = createGuildObj('g-fetch-err');
        guildFetchErr.channels.fetch.mockRejectedValueOnce(new Error('nope'));
        const playerFetchErr: any = {
            guild: guildFetchErr,
            voice: { channelId: 'vc-3' },
            sendMessage: vi.fn(async () => undefined),
            disconnect: vi.fn(async () => undefined),
            setAlternate: vi.fn(async () => undefined),
            memory: { isAutoplayActive: false, alternate: false },
        };

        const badPlayer: any = {
            guild: { id: 'g-bad', client: {} },
            get voice() {
                throw new Error('broken player');
            },
        };
        store.set('settings.stay.enabled', true);

        mainClientState.client = {
            music: {
                players: {
                    cache: new Map<string, any>([
                        ['g-bad', badPlayer],
                        ['g-empty', playerEmpty],
                        ['g-humans', playerHumans],
                        ['g-fetch-err', playerFetchErr],
                    ]),
                },
            },
        };

        const service = new PremiumSweepService();
        await service.sweep();

        expect(playerEmpty.sendMessage).toHaveBeenCalledWith(
            'Premium ended',
            expect.anything(),
        );
        expect(playerEmpty.disconnect).toHaveBeenCalledTimes(1);

        expect(store.get('settings.stay.enabled')).toBe(false);
        expect(playerHumans.disconnect).not.toHaveBeenCalled();
        expect(playerHumans.memory.isAutoplayActive).toBe(false);
        expect(playerHumans.memory.autoplayQueue).toEqual([]);
        expect(playerHumans.setAlternate).toHaveBeenCalledWith(false);
        expect(playerHumans.sendMessage).toHaveBeenCalledWith(
            'SQ Whitelist ended',
            expect.anything(),
        );
        expect(playerFetchErr.disconnect).not.toHaveBeenCalled();
    });

    it('restores active session features and reconnects stay channel after premium renewal', async () => {
        testSettings.features.web.enabled = true;
        store.set('settings.stay.enabled', false);
        store.set('settings.stay.text', 'tc-1');
        store.set('settings.stay.channel', 'vc-1');
        store.set('settings.smartqueue', true);

        const guildActive = createGuildObj('g-active');
        const activePlayer: any = {
            guild: guildActive,
            memory: { adPlaytimeMs: 999, alternate: false },
            timeout: { standard: setTimeout(() => undefined, 5000) },
            setAlternate: vi.fn(async () => undefined),
            sendMessage: vi.fn(async () => undefined),
        };

        const guildReconnect = createGuildObj('g-reconnect');
        guildReconnect.channels.fetch.mockResolvedValueOnce({ id: 'tc-1' });
        const newPlayer: any = {
            queue: { channel: null },
            voice: { connect: vi.fn() },
            sendMessage: vi.fn(async () => undefined),
            disconnect: vi.fn(),
        };

        const guildMissingChannel = createGuildObj('g-missing-tc');
        guildMissingChannel.channels.fetch.mockResolvedValueOnce(null);
        const failPlayer: any = {
            queue: { channel: null },
            voice: { connect: vi.fn() },
            sendMessage: vi.fn(),
            disconnect: vi.fn(),
        };

        const playersCache = new Map<string, any>([['g-active', activePlayer]]);
        const guildsCache = new Map<string, any>([
            ['g-active', guildActive],
            ['g-reconnect', guildReconnect],
            ['g-missing-tc', guildMissingChannel],
        ]);

        mainClientState.client = {
            guilds: { cache: guildsCache },
            music: {
                players: {
                    cache: playersCache,
                    create: vi.fn((g) =>
                        g.id === 'g-reconnect' ? newPlayer : failPlayer,
                    ),
                },
            },
        };

        await PremiumSweepService.restoreFeatures('unknown-guild');
        await PremiumSweepService.restoreFeatures('g-active');

        expect(activePlayer.memory.adPlaytimeMs).toBe(0);
        expect(store.get('ads.playtimeMs')).toBe(0);
        expect(store.get('settings.stay.enabled')).toBe(true);
        expect(activePlayer.timeout.standard).toBeUndefined();
        expect(activePlayer.setAlternate).toHaveBeenCalledWith(true);

        await PremiumSweepService.restoreFeatures('g-reconnect');
        expect(newPlayer.voice.connect).toHaveBeenCalledWith('vc-1', {
            deafened: true,
        });
        expect(newPlayer.sendMessage).toHaveBeenCalledWith(
            'Stay Whitelist restored',
            expect.anything(),
        );

        await PremiumSweepService.restoreFeatures('g-missing-tc');
        expect(failPlayer.disconnect).toHaveBeenCalledTimes(1);
    });
});
