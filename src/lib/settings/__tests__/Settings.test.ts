import { ForceType, MessageOptionsBuilderType } from '#src/lib/ReplyHandler';
import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { acceptableSources } from '#src/lib/util/constants';
import {
    Collection,
    ComponentType,
    MentionableSelectMenuBuilder,
    RoleSelectMenuBuilder,
    StringSelectMenuBuilder,
    UserSelectMenuBuilder,
} from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import {
    ContentLogicHandler,
    GeneralLogicHandler,
    PlaybackLogicHandler,
    SettingsCategory,
    SettingsRenderer,
} from '../index';

describe('settings UI & logic handlers', () => {
    let store: Map<string, any>;

    beforeEach(() => {
        store = new Map<string, any>();
        data.guild = {
            get: vi.fn(async (_id, key) => store.get(key)),
            set: vi.fn(async (_id, key, val) => {
                store.set(key, val);
                return true;
            }),
            unset: vi.fn(async (_id, key) => {
                store.delete(key);
                return true;
            }),
        } as any;

        const col = new Collection<string, unknown>();
        const localeProxy = new Proxy(
            {},
            {
                get(_t, prop: string) {
                    if (prop === 'GREETINGS') return { HI: 'Hi' };
                    return prop;
                },
            },
        );
        col.set('en', {
            CMD: {
                SETTINGS: {
                    MISC: {
                        MAIN_MENU: {
                            TITLE: 'Settings',
                            HEADER: 'Settings for %1',
                            DESCRIPTION: 'Configure',
                        },
                        GENERAL: {
                            NAME: 'General',
                            DESCRIPTION: 'General desc',
                            SETTINGS: {
                                PREMIUM: {
                                    NAME: 'Premium',
                                    DESCRIPTION: 'Premium desc',
                                    STATE: {
                                        ACTIVE_LIFETIME_MESSAGE: 'Lifetime',
                                        ACTIVE_MESSAGE: 'Expires <t:%1:R>',
                                    },
                                },
                                LANGUAGE: { NAME: 'Lang', DESCRIPTION: 'Lang desc' },
                                DJ: { NAME: 'DJ', DESCRIPTION: 'DJ desc' },
                                SILENTMESSAGES: {
                                    NAME: 'Silent',
                                    DESCRIPTION: 'Silent desc',
                                },
                            },
                        },
                        PLAYBACK: {
                            NAME: 'Playback',
                            DESCRIPTION: 'Playback desc',
                            SETTINGS: {
                                NOTIFYIN247: { NAME: 'N247', DESCRIPTION: 'D' },
                                PAUSEALONE247: { NAME: 'PA247', DESCRIPTION: 'D' },
                                SOURCE: { NAME: 'Src', DESCRIPTION: 'D' },
                                AUTOPLAY: { NAME: 'AP', DESCRIPTION: 'D' },
                                SMARTQUEUE: { NAME: 'SQ', DESCRIPTION: 'D' },
                            },
                        },
                        CONTENT: {
                            NAME: 'Content',
                            DESCRIPTION: 'Content desc',
                            SETTINGS: {
                                FORMAT: {
                                    NAME: 'Format',
                                    DESCRIPTION: 'D',
                                    OPTIONS: {
                                        SIMPLE: 'Simple',
                                        DETAILED: 'Detailed',
                                    },
                                },
                                SHOWARTIST: { NAME: 'Artist', DESCRIPTION: 'D' },
                                AUTOLYRICS: { NAME: 'Lyrics', DESCRIPTION: 'D' },
                                SHOWSOURCELABELS: {
                                    NAME: 'Labels',
                                    DESCRIPTION: 'D',
                                },
                                CONTROLS: { NAME: 'Controls', DESCRIPTION: 'D' },
                            },
                        },
                    },
                },
            },
            MISC: {
                BACK: 'Back',
                ACTIVE: 'Active',
                GET_PREMIUM: 'Get Premium',
                SET: 'Set',
                ENABLED: 'Enabled',
                DISABLED: 'Disabled',
                SOURCES: {
                    YOUTUBE: 'YouTube',
                    SPOTIFY: 'Spotify',
                },
            },
            FEATURE: {
                DISABLED: { DEFAULT: 'Feature disabled' },
                NO_PERMISSION: {
                    DEFAULT: 'No permission',
                    PREMIUM: 'Premium required',
                },
            },
        });
        col.set('incomplete', {
            CMD: {
                SETTINGS: {
                    MISC: {
                        MAIN_MENU: { TITLE: 'T' },
                    },
                },
            },
        });
        expect(localeProxy).toBeDefined();
        setLocales(col);
        acceptableSources.youtube = 'ytsearch:';
    });

    afterEach(() => {
        data.guild = null as any;
        for (const key of Object.keys(acceptableSources)) {
            delete acceptableSources[key];
        }
    });

    async function makeWrappedGuild(overrides: Record<string, any> = {}) {
        const { QuaverGuild } = await import('#src/lib/guild');
        const emitMock = vi.fn();
        const rawGuild: any = {
            id: 'guild-1',
            name: 'My Server',
            client: {
                io: { to: vi.fn(() => ({ emit: emitMock })) },
                music: { players: { fetch: vi.fn(async () => undefined) } },
            },
            ...overrides,
        };
        const wrapped = await QuaverGuild.wrap(rawGuild);
        return { wrapped, rawGuild, emitMock };
    }

    describe('SettingsRenderer', () => {
        it('renders main menu, sub-menus, and unknown categories', async () => {
            const { wrapped } = await makeWrappedGuild();
            const main = SettingsRenderer.renderMainMenu(wrapped);
            expect(main.toJSON().components.length).toBeGreaterThan(3);

            const unknown = await SettingsRenderer.renderSubMenu(
                wrapped,
                'other' as SettingsCategory,
            );
            expect(unknown.toJSON().components.length).toBeGreaterThan(0);

            testSettings.premiumEnabled = true;
            testSettings.features.stay.whitelist = true;
            testSettings.features.stay.premium = true;
            testSettings.features.web.dashboardURL = 'https://dash.example.com';
            const genNonPremium = await SettingsRenderer.renderSubMenu(
                wrapped,
                SettingsCategory.General,
            );
            expect(JSON.stringify(genNonPremium.toJSON())).toContain(
                'Get Premium',
            );

            store.set('features.premium', -1);
            const { wrapped: enPrem } = await makeWrappedGuild();
            const genPremium = await SettingsRenderer.renderSubMenu(
                enPrem,
                SettingsCategory.General,
            );
            expect(JSON.stringify(genPremium.toJSON())).toContain('Active');

            store.set('settings.locale', 'xx');
            const { wrapped: unknownLoc } = await makeWrappedGuild();
            const genUnknown = await SettingsRenderer.renderSubMenu(
                unknownLoc,
                SettingsCategory.General,
            );
            expect(JSON.stringify(genUnknown.toJSON())).toContain(
                'Unknown (xx)',
            );

            const playback = await SettingsRenderer.renderSubMenu(
                wrapped,
                SettingsCategory.Playback,
            );
            expect(JSON.stringify(playback.toJSON())).toContain('YouTube');
        });

        it('disables controls in simple format and resets showsourcelabels when source emojis are incomplete', async () => {
            testSettings.emojis.youtube = '';
            store.set('settings.showsourcelabels', true);
            const { wrapped } = await makeWrappedGuild();
            const contentSimple = await SettingsRenderer.renderSubMenu(
                wrapped,
                SettingsCategory.Content,
            );
            expect(store.get('settings.showsourcelabels')).toBe(false);
            expect(JSON.stringify(contentSimple.toJSON())).toContain(
                '"disabled":true',
            );

            testSettings.emojis.youtube = '<:yt:1>';
            store.set('settings.format', 'detailed');
            store.set('settings.showsourcelabels', true);
            const contentDetailed = await SettingsRenderer.renderSubMenu(
                wrapped,
                SettingsCategory.Content,
            );
            expect(JSON.stringify(contentDetailed.toJSON())).toContain(
                'showsourcelabels',
            );
        });

        it('constructs picker modals for String, Role, Mentionable, and User select menus', async () => {
            const { wrapped } = await makeWrappedGuild();
            expect(
                SettingsRenderer.renderPickerModal(
                    wrapped,
                    SettingsCategory.General,
                    'language',
                    new StringSelectMenuBuilder()
                        .setCustomId('language')
                        .addOptions({ label: 'English', value: 'en' }),
                ).toJSON().custom_id,
            ).toBe('settings:general:language');

            expect(
                SettingsRenderer.renderPickerModal(
                    wrapped,
                    SettingsCategory.General,
                    'dj',
                    new RoleSelectMenuBuilder().setCustomId('dj'),
                ).toJSON().components,
            ).toHaveLength(1);

            expect(
                SettingsRenderer.renderPickerModal(
                    wrapped,
                    SettingsCategory.General,
                    'dj',
                    new MentionableSelectMenuBuilder().setCustomId('m'),
                ).toJSON().components,
            ).toHaveLength(1);

            expect(
                SettingsRenderer.renderPickerModal(
                    wrapped,
                    SettingsCategory.General,
                    'dj',
                    new UserSelectMenuBuilder().setCustomId('u'),
                ).toJSON().components,
            ).toHaveLength(1);
        });
    });

    describe('GeneralLogicHandler', () => {
        it('handles premium, language, dj, and silentmessages button presses and modal submits', async () => {
            const { wrapped } = await makeWrappedGuild();
            const reply = vi.fn();
            const showModal = vi.fn();
            const btnInt: any = {
                guild: wrapped,
                user: { id: testSettings.managers[0] },
                replyHandler: { reply },
                showModal,
            };

            store.set('features.premium', -1);
            await GeneralLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'premium',
            );
            expect(reply).toHaveBeenLastCalledWith('Lifetime', {
                ephemeral: true,
            });

            store.set('features.premium', 60000);
            await GeneralLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'premium',
            );
            expect(reply).toHaveBeenLastCalledWith('Expires <t:60:R>', {
                ephemeral: true,
            });

            await GeneralLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'language',
            );
            await GeneralLogicHandler.handleButtonPress(wrapped, btnInt, 'dj');
            expect(showModal).toHaveBeenCalledTimes(2);

            await GeneralLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'silentmessages',
            );
            expect(store.get('settings.silentmessages')).toBe(false);
            expect(reply).toHaveBeenLastCalledWith(expect.anything(), {
                force: ForceType.Update,
            });

            const missingLangModal: any = {
                guild: wrapped,
                user: { id: 'regular-user' },
                fields: { getStringSelectValues: () => ['does-not-exist'] },
                replyHandler: { reply },
            };
            await GeneralLogicHandler.handleModalSubmit(
                wrapped,
                missingLangModal,
                'language',
            );
            expect(reply).toHaveBeenLastCalledWith(
                'That language does not exist.',
                { type: MessageOptionsBuilderType.Error, ephemeral: true },
            );

            const incompleteModal: any = {
                guild: wrapped,
                user: { id: testSettings.managers[0] },
                fields: { getStringSelectValues: () => ['incomplete'] },
                replyHandler: { reply },
            };
            await GeneralLogicHandler.handleModalSubmit(
                wrapped,
                incompleteModal,
                'language',
            );
            expect(reply).toHaveBeenLastCalledWith(
                expect.stringContaining('Missing strings:'),
                expect.objectContaining({
                    force: ForceType.FollowUp,
                    type: MessageOptionsBuilderType.Warning,
                }),
            );

            incompleteModal.user.id = 'non-manager';
            await GeneralLogicHandler.handleModalSubmit(
                wrapped,
                incompleteModal,
                'language',
            );
            expect(reply).toHaveBeenLastCalledWith(
                expect.not.stringContaining('Missing strings:'),
                expect.objectContaining({ force: ForceType.FollowUp }),
            );

            const djModal: any = {
                guild: wrapped,
                fields: {
                    getField: (_id: string, type: ComponentType) =>
                        type === ComponentType.RoleSelect
                            ? { values: ['role-1'] }
                            : { values: [] },
                },
                replyHandler: { reply },
            };
            await GeneralLogicHandler.handleModalSubmit(wrapped, djModal, 'dj');
            expect(store.get('settings.dj')).toBe('role-1');

            djModal.fields.getField = () => ({ values: [] });
            await GeneralLogicHandler.handleModalSubmit(wrapped, djModal, 'dj');
            expect(store.has('settings.dj')).toBe(false);
        });
    });

    describe('PlaybackLogicHandler', () => {
        it('handles notifyin247, pausealone247, source, autoplay, and smartqueue interactions', async () => {
            testSettings.features.web.enabled = true;
            const { wrapped, rawGuild, emitMock } = await makeWrappedGuild();
            const reply = vi.fn();
            const showModal = vi.fn();
            const btnInt: any = {
                guild: rawGuild,
                user: { id: 'u-1', tag: 'U#1' },
                replyHandler: { reply },
                showModal,
            };

            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'notifyin247',
            );
            expect(store.get('settings.notifyin247')).toBe(false);

            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'pausealone247',
            );
            expect(store.get('settings.pausealone247')).toBe(true);

            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'source',
            );
            expect(showModal).toHaveBeenCalledTimes(1);

            await PlaybackLogicHandler.handleModalSubmit(
                wrapped,
                {
                    guild: rawGuild,
                    fields: { getStringSelectValues: () => ['spotify'] },
                    replyHandler: { reply },
                } as any,
                'source',
            );
            expect(store.get('settings.source')).toBe('spotify');

            testSettings.features.autoplay.enabled = false;
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autoplay',
            );
            expect(reply).toHaveBeenLastCalledWith('Feature disabled', {
                type: MessageOptionsBuilderType.Error,
            });

            testSettings.features.autoplay.enabled = true;
            testSettings.features.autoplay.whitelist = true;
            testSettings.features.autoplay.premium = true;
            testSettings.premiumEnabled = true;
            testSettings.features.web.dashboardURL = 'https://dash.example.com';
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autoplay',
            );
            expect(reply).toHaveBeenLastCalledWith(expect.anything(), {
                type: MessageOptionsBuilderType.Error,
            });

            testSettings.features.autoplay.premium = false;
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autoplay',
            );
            expect(reply).toHaveBeenLastCalledWith('No permission', {
                type: MessageOptionsBuilderType.Error,
            });

            testSettings.features.autoplay.whitelist = false;
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autoplay',
            );
            expect(store.get('settings.autoplay')).toBe(true);
            expect(emitMock).toHaveBeenCalledWith('autoPlayFeatureUpdate', {
                enabled: true,
            });

            testSettings.features.smartqueue.enabled = false;
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'smartqueue',
            );
            testSettings.features.smartqueue.enabled = true;
            testSettings.features.smartqueue.whitelist = true;
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'smartqueue',
            );

            testSettings.features.smartqueue.whitelist = false;
            const setAlternate = vi.fn();
            rawGuild.client.music.players.fetch.mockResolvedValueOnce({
                voice: { connected: true },
                memory: { alternate: false },
                setAlternate,
            });
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'smartqueue',
            );
            expect(setAlternate).toHaveBeenCalledWith(true, btnInt.user);

            rawGuild.client.music.players.fetch.mockResolvedValueOnce(
                undefined,
            );
            await PlaybackLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'smartqueue',
            );
            expect(emitMock).toHaveBeenCalledWith('smartQueueFeatureUpdate', {
                enabled: false,
            });
        });
    });

    describe('ContentLogicHandler', () => {
        it('handles format, showartist, autolyrics, controls, and showsourcelabels buttons', async () => {
            testSettings.features.web.enabled = true;
            const { wrapped, rawGuild, emitMock } = await makeWrappedGuild();
            const reply = vi.fn();
            const btnInt: any = {
                guild: rawGuild,
                replyHandler: { reply },
            };

            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'controls',
            );
            expect(reply).not.toHaveBeenCalled();

            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'format',
            );
            expect(store.get('settings.format')).toBe('detailed');

            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'controls',
            );
            expect(store.get('settings.controls')).toBe(false);

            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'showartist',
            );
            expect(store.get('settings.showartist')).toBe(false);

            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'showsourcelabels',
            );
            expect(store.get('settings.showsourcelabels')).toBe(false);

            testSettings.features.autolyrics.enabled = false;
            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autolyrics',
            );
            expect(reply).toHaveBeenLastCalledWith('Feature disabled', {
                type: MessageOptionsBuilderType.Error,
            });

            testSettings.features.autolyrics.enabled = true;
            testSettings.features.autolyrics.whitelist = true;
            testSettings.features.autolyrics.premium = true;
            testSettings.premiumEnabled = true;
            testSettings.features.web.dashboardURL = 'https://dash.example.com';
            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autolyrics',
            );

            testSettings.features.autolyrics.premium = false;
            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autolyrics',
            );

            testSettings.features.autolyrics.whitelist = false;
            await ContentLogicHandler.handleButtonPress(
                wrapped,
                btnInt,
                'autolyrics',
            );
            expect(emitMock).toHaveBeenCalledWith('autoLyricsFeatureUpdate', {
                enabled: true,
            });
        });
    });
});
