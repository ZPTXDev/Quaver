import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    acceptableSources,
    Check,
    getPremiumURL,
    queryOverrides,
    settingsOptions,
    sourceList,
    sourceManagers,
    WHITELISTABLE_FEATURES,
    YOUTUBE_AUTOCOMPLETE_URL,
} from '../constants';
import { createDefaultTestSettings, testSettings } from '../../../../vitest.setup';

describe('constants module', () => {
    describe('enums and static constants', () => {
        it('exports expected Check enum values', () => {
            expect(Check.GuildOnly).toBe('CHECK.GUILD_ONLY');
            expect(Check.ActiveSession).toBe('CHECK.ACTIVE_SESSION');
            expect(Check.InVoice).toBe('CHECK.IN_VOICE');
            expect(Check.InSessionVoice).toBe('CHECK.IN_SESSION_VOICE');
            expect(Check.InteractionStarter).toBe(
                'CHECK.INTERACTION_STARTER',
            );
        });

        it('exports WHITELISTABLE_FEATURES in sorted order', () => {
            expect(WHITELISTABLE_FEATURES).toEqual([
                'autolyrics',
                'autoplay',
                'premium',
                'smartqueue',
                'stay',
            ]);
        });

        it('exports sourceList mappings and YouTube autocomplete URL', () => {
            expect(sourceList['https://']).toBe('http');
            expect(sourceList['http://']).toBe('http');
            expect(sourceList['ytsearch:']).toBe('youtube');
            expect(sourceList['ytmsearch:']).toBe('youtubemusic');
            expect(sourceList['spsearch:']).toBe('spotify');
            expect(sourceList['qmsearch:']).toBe('quavermusic');
            expect(YOUTUBE_AUTOCOMPLETE_URL).toContain('clients1.google.com');
        });

        it('exports runtime-mutable source collections', () => {
            expect(Array.isArray(queryOverrides)).toBe(true);
            expect(Array.isArray(sourceManagers)).toBe(true);
            expect(typeof acceptableSources).toBe('object');
        });

        it('exposes expected default settingsOptions', () => {
            expect(settingsOptions).toContain('language');
            expect(settingsOptions).toContain('format');
            expect(settingsOptions).toContain('dj');
            expect(settingsOptions).toContain('source');
            expect(settingsOptions).toContain('controls');
            expect(settingsOptions).toContain('showsourcelabels');
            expect(settingsOptions).not.toContain('premium');
        });
    });

    describe('getPremiumURL', () => {
        it('returns undefined when premiumEnabled is false', () => {
            testSettings.premiumEnabled = false;
            expect(getPremiumURL('123456')).toBeUndefined();
        });

        it('returns undefined when dashboardURL is missing', () => {
            testSettings.premiumEnabled = true;
            testSettings.features.web.dashboardURL = undefined;
            expect(getPremiumURL('123456')).toBeUndefined();
        });

        it('returns formatted URL and strips multiple trailing slashes', () => {
            testSettings.premiumEnabled = true;
            testSettings.features.web.dashboardURL = 'https://dash.example.com///';
            expect(getPremiumURL('987654')).toBe(
                'https://dash.example.com/guild/987654?premium=true',
            );
        });
    });

    describe('settingsOptions dynamic generation', () => {
        beforeEach(() => {
            vi.resetModules();
        });

        it('includes premium when premiumEnabled and a whitelisted premium feature are enabled', async () => {
            const customSettings = createDefaultTestSettings();
            customSettings.premiumEnabled = true;
            customSettings.features.stay.enabled = true;
            customSettings.features.stay.whitelist = true;
            customSettings.features.stay.premium = true;

            vi.doMock('#src/lib/util/settings', () => ({
                settings: customSettings,
            }));

            const mod = await import('../constants');
            expect(mod.settingsOptions[0]).toBe('premium');
            expect(mod.settingsOptions).toContain('notifyin247');
            expect(mod.settingsOptions).toContain('pausealone247');
            expect(mod.settingsOptions).toContain('autolyrics');
            expect(mod.settingsOptions).toContain('autoplay');
            expect(mod.settingsOptions).toContain('smartqueue');
        });

        it('omits premium and disabled optional features when disabled in settings', async () => {
            const customSettings = createDefaultTestSettings();
            customSettings.premiumEnabled = true;
            customSettings.features.stay.enabled = false;
            customSettings.features.autolyrics.enabled = false;
            customSettings.features.autoplay.enabled = false;
            customSettings.features.smartqueue.enabled = false;

            vi.doMock('#src/lib/util/settings', () => ({
                settings: customSettings,
            }));

            const mod = await import('../constants');
            expect(mod.settingsOptions).toEqual([
                'language',
                'format',
                'dj',
                'source',
                'controls',
                'showsourcelabels',
            ]);
        });
    });
});
