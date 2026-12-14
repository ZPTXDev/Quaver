import { Response } from '#src/events/web/update';
import { MessageOptionsBuilderType } from '#src/lib/ReplyHandler';
import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { LavalinkWSClientState } from '#src/lib/music/lavalink';
import {
    ButtonStyle,
    ChannelType,
    Collection,
    GuildMember,
    PermissionsBitField,
} from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import {
    type GuildBuilders,
    GuildFeatures,
    GuildSettings,
    PlayerCreationError,
    QuaverGuild,
    WhitelistStatus,
} from '../index';

function makeGuildMember(overrides: Record<string, any> = {}): any {
    const member = Object.create(GuildMember.prototype);
    const props: Record<string, any> = {
        id: 'member-1',
        voice: {
            channelId: 'vc-1',
            channel: {
                id: 'vc-1',
                type: ChannelType.GuildVoice,
                permissionsFor: vi.fn(
                    () =>
                        new PermissionsBitField([
                            PermissionsBitField.Flags.ViewChannel,
                            PermissionsBitField.Flags.SendMessages,
                            PermissionsBitField.Flags.Connect,
                            PermissionsBitField.Flags.Speak,
                            PermissionsBitField.StageModerator,
                        ]),
                ),
            },
        },
        ...overrides,
    };
    for (const [key, value] of Object.entries(props)) {
        Object.defineProperty(member, key, {
            value,
            writable: true,
            configurable: true,
            enumerable: true,
        });
    }
    return member;
}

describe('guild module', () => {
    beforeEach(() => {
        const col = new Collection<string, unknown>();
        col.set('en', {
            MISC: { ENABLE: 'Enable', DISABLE: 'Disable' },
            DISCORD: {
                CHANNEL_UNSUPPORTED: 'Unsupported channel',
                INSUFFICIENT_PERMISSIONS: {
                    BOT: {
                        BASIC: 'Missing basic perms',
                        STAGE: 'Missing stage perm',
                        TIMED_OUT: 'Bot timed out',
                    },
                },
            },
            CHECK: {
                IN_VOICE: 'Must be in voice',
            },
            MUSIC: {
                NOT_READY: 'Music not ready',
            },
        });
        setLocales(col);
    });

    afterEach(() => {
        data.guild = null as any;
    });

    it('exposes WhitelistStatus and PlayerCreationError enum values', () => {
        expect(WhitelistStatus.NotWhitelisted).toBe(0);
        expect(WhitelistStatus.Expired).toBe(1);
        expect(WhitelistStatus.Temporary).toBe(2);
        expect(WhitelistStatus.Permanent).toBe(3);
        expect(PlayerCreationError.BotTimedOut).toBe(0);
        expect(PlayerCreationError.NoVoiceChannel).toBe(1);
        expect(PlayerCreationError.GuildUnavailable).toBe(2);
    });

    describe('GuildSettings', () => {
        it('delegates get, set, and unset with settings. prefix', async () => {
            const store = new Map<string, any>();
            data.guild = {
                get: vi.fn(async (_id, k) => store.get(k)),
                set: vi.fn(async (_id, k, v) => {
                    store.set(k, v);
                    return true;
                }),
                unset: vi.fn(async (_id, k) => store.delete(k)),
            } as any;
            const gs = new GuildSettings({ id: 'g-1' } as any);

            await expect(gs.set('locale', 'fil')).resolves.toBe(true);
            await expect(gs.get('locale')).resolves.toBe('fil');
            await expect(gs.unset('locale')).resolves.toBe(true);
            await expect(gs.get('locale')).resolves.toBeUndefined();
        });
    });

    describe('GuildFeatures', () => {
        it('handles get, set, unset and all checkWhitelisted/isFeatureActive branches', async () => {
            const store = new Map<string, any>();
            data.guild = {
                get: vi.fn(async (_id, k) => store.get(k)),
                set: vi.fn(async (_id, k, v) => {
                    store.set(k, v);
                    return true;
                }),
                unset: vi.fn(async (_id, k) => store.delete(k)),
            } as any;
            const gf = new GuildFeatures({ id: 'g-1' } as any);

            await gf.set('stay.whitelisted', -1);
            await expect(gf.get('stay.whitelisted')).resolves.toBe(-1);
            await gf.unset('stay.whitelisted');
            await expect(gf.get('stay.whitelisted')).resolves.toBeUndefined();

            testSettings.features.stay.whitelist = false;
            await expect(gf.checkWhitelisted('stay')).resolves.toBe(
                WhitelistStatus.Permanent,
            );

            testSettings.features.stay.enabled = false;
            await expect(gf.isFeatureActive('stay')).resolves.toBe(false);

            testSettings.features.stay.enabled = true;
            await expect(gf.isFeatureActive('stay')).resolves.toBe(true);

            testSettings.features.stay.whitelist = true;
            await expect(gf.checkWhitelisted('stay')).resolves.toBe(
                WhitelistStatus.NotWhitelisted,
            );
            await expect(gf.isFeatureActive('stay')).resolves.toBe(false);

            store.set('features.stay.whitelisted', Date.now() - 5000);
            await expect(gf.checkWhitelisted('stay')).resolves.toBe(
                WhitelistStatus.Expired,
            );
            await expect(gf.isFeatureActive('stay')).resolves.toBe(false);

            store.set('features.stay.whitelisted', -1);
            await expect(gf.checkWhitelisted('stay')).resolves.toBe(
                WhitelistStatus.Permanent,
            );
            await expect(gf.isFeatureActive('stay')).resolves.toBe(true);

            store.set('features.stay.whitelisted', Date.now() + 60000);
            await expect(gf.checkWhitelisted('stay')).resolves.toBe(
                WhitelistStatus.Temporary,
            );
            await expect(gf.isFeatureActive('stay')).resolves.toBe(true);

            testSettings.premiumEnabled = true;
            testSettings.features.stay.premium = true;
            await expect(gf.checkWhitelisted('stay')).resolves.toBe(
                WhitelistStatus.NotWhitelisted,
            );
            store.set('features.premium', -1);
            await expect(gf.checkWhitelisted('stay')).resolves.toBe(
                WhitelistStatus.Permanent,
            );
            await expect(gf.checkWhitelisted('premium')).resolves.toBe(
                WhitelistStatus.Permanent,
            );
        });
    });

    describe('GuildBuilders', () => {
        it('constructs localized Discord builders and button toggles cleanly', async () => {
            data.guild = { get: vi.fn(async () => 'en') } as any;
            const guild = await QuaverGuild.wrap({
                id: 'g-1',
                client: {},
            } as any);
            const builders: GuildBuilders = guild.builders;

            const enabledToggles = builders.buttonToggles('stay', true);
            expect(enabledToggles[0].toJSON()).toMatchObject({
                custom_id: 'stay:enable',
                style: ButtonStyle.Success,
                disabled: true,
                label: 'Enable',
            });
            expect(enabledToggles[1].toJSON()).toMatchObject({
                custom_id: 'stay:disable',
                style: ButtonStyle.Secondary,
                disabled: false,
                label: 'Disable',
            });

            const disabledToggles = builders.buttonToggles('stay', false);
            expect(disabledToggles[0].toJSON().disabled).toBe(false);
            expect(disabledToggles[1].toJSON().style).toBe(ButtonStyle.Success);

            expect(
                builders.buttonLocale('MISC.ENABLE').toJSON().label,
            ).toBe('Enable');
            expect(
                builders.labelLocale('MISC.ENABLE').data.label,
            ).toBe('Enable');
            expect(
                builders.stringSelectMenuLocale('MISC.ENABLE').data.placeholder,
            ).toBe('Enable');
            expect(
                builders.textDisplayLocale('MISC.ENABLE').toJSON().content,
            ).toBe('Enable');
        });
    });

    describe('QuaverGuild', () => {
        function createDiscordGuild(overrides: Record<string, any> = {}): any {
            const emitMock = vi.fn();
            const toMock = vi.fn(() => ({ emit: emitMock }));
            return {
                id: 'g-1',
                name: 'Test Guild',
                client: {
                    user: { id: 'bot-1' },
                    io: { to: toMock },
                    music: {
                        ws: { state: LavalinkWSClientState.Ready },
                        players: {
                            fetch: vi.fn(async () => undefined),
                            create: vi.fn(),
                        },
                    },
                },
                members: {
                    fetchMe: vi.fn(async () => ({
                        isCommunicationDisabled: () => false,
                    })),
                },
                ...overrides,
            };
        }

        it('rejects null/undefined guild and wraps valid guild with proxy delegation', async () => {
            await expect(QuaverGuild.wrap(null as any)).rejects.toThrow(
                'Guild is required',
            );
            data.guild = { get: vi.fn(async () => undefined) } as any;
            const raw = createDiscordGuild();
            const wrapped = await QuaverGuild.wrap(raw);
            expect(wrapped.localeCode).toBe('en');
            expect(wrapped.name).toBe('Test Guild');
            expect(wrapped.locale('MISC.ENABLE')).toBe('Enable');

            testSettings.features.web.enabled = false;
            wrapped.sendWebUpdate('evt', 1);
            expect(raw.client.io.to).not.toHaveBeenCalled();

            testSettings.features.web.enabled = true;
            wrapped.sendWebUpdate('evt', 1);
            expect(raw.client.io.to).toHaveBeenCalledWith('guild:g-1');
        });

        it('evaluates all checkPlayerCompatibility stages in boolean and webResponse modes', async () => {
            data.guild = { get: vi.fn(async () => 'en') } as any;
            const raw = createDiscordGuild();
            const wrapped = await QuaverGuild.wrap(raw);
            const reply = vi.fn();
            const replyHandler: any = { reply };

            await expect(
                wrapped.checkPlayerCompatibility({
                    member: makeGuildMember(),
                    textChannel: { type: ChannelType.DM } as any,
                    replyHandler,
                }),
            ).resolves.toBe(false);
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: makeGuildMember(),
                    textChannel: { type: ChannelType.DM } as any,
                    replyHandler,
                    webResponse: true,
                }),
            ).resolves.toBe(Response.GenericError);

            await expect(
                wrapped.checkPlayerCompatibility({
                    member: {} as any,
                    webResponse: true,
                }),
            ).resolves.toBe(Response.GenericError);

            const notInVoice = makeGuildMember({
                voice: { channelId: null },
                client: raw.client,
            });
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: notInVoice,
                    runChecks: true,
                    replyHandler,
                    webResponse: true,
                }),
            ).resolves.toBe(Response.UserNotInChannelError);

            const missingBasicMember = makeGuildMember({
                voice: {
                    channelId: 'vc-1',
                    channel: {
                        type: ChannelType.GuildVoice,
                        permissionsFor: () => new PermissionsBitField([]),
                    },
                },
            });
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: missingBasicMember,
                    replyHandler,
                    webResponse: true,
                }),
            ).resolves.toBe(Response.BotPermissionError);

            const missingStageMember = makeGuildMember({
                voice: {
                    channelId: 'vc-1',
                    channel: {
                        type: ChannelType.GuildStageVoice,
                        permissionsFor: () =>
                            new PermissionsBitField([
                                PermissionsBitField.Flags.ViewChannel,
                                PermissionsBitField.Flags.Connect,
                                PermissionsBitField.Flags.Speak,
                            ]),
                    },
                },
            });
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: missingStageMember,
                    replyHandler,
                    webResponse: false,
                }),
            ).resolves.toBe(false);

            raw.members.fetchMe.mockResolvedValueOnce({
                isCommunicationDisabled: () => true,
            });
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: makeGuildMember(),
                    replyHandler,
                    webResponse: true,
                }),
            ).resolves.toBe(Response.BotTimedOutError);

            raw.client.music.ws.state = LavalinkWSClientState.Idle;
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: makeGuildMember(),
                    replyHandler,
                    webResponse: true,
                }),
            ).resolves.toBe(Response.NotReadyError);

            raw.client.music.ws.state = LavalinkWSClientState.Ready;
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: makeGuildMember(),
                    webResponse: true,
                }),
            ).resolves.toBe(Response.Success);
            await expect(
                wrapped.checkPlayerCompatibility({
                    member: makeGuildMember(),
                }),
            ).resolves.toBe(true);
        });

        it('creates and initializes players in getPlayer cleanly', async () => {
            const store = new Map<string, any>([['settings.smartqueue', true]]);
            data.guild = {
                get: vi.fn(async (_id, k) => store.get(k)),
            } as any;
            const raw = createDiscordGuild();
            const wrapped = await QuaverGuild.wrap(raw);

            const existingPlayer: any = { voice: { connected: true } };
            raw.client.music.players.fetch.mockResolvedValueOnce(
                existingPlayer,
            );
            await expect(wrapped.getPlayer()).resolves.toBe(existingPlayer);

            raw.client.music.players.fetch.mockResolvedValueOnce(undefined);
            await expect(wrapped.getPlayer()).resolves.toBeUndefined();

            const createdPlayer: any = {
                queue: { channel: null },
                voice: { connect: vi.fn() },
                setAlternate: vi.fn(async () => undefined),
                disconnect: vi.fn(),
            };
            raw.client.music.players.create.mockReturnValue(createdPlayer);

            const res = await wrapped.getPlayer({
                textChannel: { id: 'tc-1' } as any,
                voiceChannelId: 'vc-1',
            });
            expect(res).toBe(createdPlayer);
            expect(createdPlayer.voice.connect).toHaveBeenCalledWith('vc-1', {
                deafened: true,
            });
            expect(createdPlayer.setAlternate).toHaveBeenCalledWith(true);

            raw.client.music.players.fetch.mockResolvedValueOnce(undefined);
            raw.members.fetchMe.mockResolvedValueOnce({
                isCommunicationDisabled: () => true,
            });
            const replyHandler = { reply: vi.fn() } as any;
            await expect(
                wrapped.getPlayer({
                    textChannel: { id: 'tc-1' } as any,
                    voiceChannelId: 'vc-1',
                    replyHandler,
                }),
            ).resolves.toBeUndefined();
            expect(replyHandler.reply).toHaveBeenCalledWith(
                'Bot timed out',
                { type: MessageOptionsBuilderType.Error },
            );
        });
    });
});
