import { MessageOptionsBuilderType } from '#src/lib/ReplyHandler';
import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { Check } from '#src/lib/util/constants';
import {
    Collection,
    GuildMember,
    PermissionsBitField,
    SlashCommandBuilder,
} from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    AutocompleteHandler,
    BaseHandler,
    ButtonHandler,
    ChatInputCommandHandler,
    EventHandler,
    ModalSubmitHandler,
    RoleSelectMenuHandler,
    StringSelectMenuHandler,
} from '../index';

function makeGuildMember(overrides: Record<string, any> = {}): any {
    const member = Object.create(GuildMember.prototype);
    const props: Record<string, any> = {
        id: 'user-1',
        voice: { channelId: 'vc-1' },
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

class CustomUnconfiguredHandler extends BaseHandler {
    execute = vi.fn();

    setExecute(fn: (...args: unknown[]) => void): this {
        this.execute = fn;
        return this;
    }
}

class UnnamedBaseHandler extends CustomUnconfiguredHandler {
    override readonly type = 'BaseHandler';
}

describe('builders module', () => {
    afterEach(() => {
        data.guild = null as any;
    });

    describe('BaseHandler and subclasses', () => {
        it('tracks handler type guards across all concrete handler builders', () => {
            const unconfigured = new UnnamedBaseHandler();
            expect(unconfigured.isUnconfiguredHandler()).toBe(true);
            expect(unconfigured.isComponentHandler()).toBe(false);
            expect(unconfigured.validate()).toBe(true);

            const auto = new AutocompleteHandler().setExecute(vi.fn());
            expect(auto.isAutocompleteHandler()).toBe(true);
            expect(auto.validate()).toBe(true);

            const button = new ButtonHandler().setExecute(vi.fn());
            expect(button.isButtonHandler()).toBe(true);
            expect(button.isComponentHandler()).toBe(true);

            const modal = new ModalSubmitHandler().setExecute(vi.fn());
            expect(modal.isModalSubmitHandler()).toBe(true);
            expect(modal.isComponentHandler()).toBe(true);

            const role = new RoleSelectMenuHandler().setExecute(vi.fn());
            expect(role.isRoleSelectMenuHandler()).toBe(true);
            expect(role.isComponentHandler()).toBe(true);

            const str = new StringSelectMenuHandler().setExecute(vi.fn());
            expect(str.isStringSelectMenuHandler()).toBe(true);
            expect(str.isComponentHandler()).toBe(true);

            const cmd = new ChatInputCommandHandler();
            expect(cmd.isChatInputCommandHandler()).toBe(true);

            const evt = new EventHandler();
            expect(evt.isEventHandler()).toBe(true);
        });

        it('binds execute context cleanly for autocomplete and component handlers', async () => {
            const btnSpy = vi.fn();
            const btn = new ButtonHandler().setExecute(function (this: unknown) {
                btnSpy(this);
            });
            await btn.execute({} as any);
            expect(btnSpy).toHaveBeenCalledWith(btn);

            const autoSpy = vi.fn();
            const auto = new AutocompleteHandler().setExecute(function (this: unknown) {
                autoSpy(this);
            });
            await auto.execute({} as any);
            expect(autoSpy).toHaveBeenCalledWith(auto);

            const modalSpy = vi.fn();
            const modal = new ModalSubmitHandler().setExecute(function (this: unknown) {
                modalSpy(this);
            });
            await modal.execute({} as any);
            expect(modalSpy).toHaveBeenCalledWith(modal);

            const roleSpy = vi.fn();
            const role = new RoleSelectMenuHandler().setExecute(function (this: unknown) {
                roleSpy(this);
            });
            await role.execute({} as any);
            expect(roleSpy).toHaveBeenCalledWith(role);

            const strSpy = vi.fn();
            const str = new StringSelectMenuHandler().setExecute(function (this: unknown) {
                strSpy(this);
            });
            await str.execute({} as any);
            expect(strSpy).toHaveBeenCalledWith(str);
        });

        it('validates false before setExecute and throws in getFailedChecks when guild ID has no member', async () => {
            const btn = new ButtonHandler();
            expect(btn.validate()).toBe(false);
            btn.setChecks([Check.GuildOnly]);
            await expect(btn.getFailedChecks('guild-1')).rejects.toThrow(
                'Member must be provided when guild ID is provided.',
            );
        });

        it('evaluates all Check variants via both guildId and interaction overloads', async () => {
            const fetch = vi.fn(async () => null);
            const member = makeGuildMember({
                id: 'member-1',
                voice: { channelId: null },
                client: { music: { players: { fetch } } },
            });
            const componentInteraction: any = {
                guild: null,
                member,
                isButton: () => true,
                isModalSubmit: () => false,
                isRoleSelectMenu: () => false,
                isStringSelectMenu: () => false,
                message: {
                    interactionMetadata: { user: { id: 'starter-2' } },
                },
            };

            const handler = new ButtonHandler().setChecks([
                Check.GuildOnly,
                Check.ActiveSession,
                Check.InVoice,
                Check.InSessionVoice,
                Check.InteractionStarter,
            ]);

            expect(await handler.getFailedChecks(componentInteraction)).toEqual([
                Check.GuildOnly,
                Check.ActiveSession,
                Check.InVoice,
                Check.InteractionStarter,
            ]);

            fetch.mockResolvedValue({ voice: { channelId: 'vc-other' } });
            const memberInOtherVc = makeGuildMember({
                id: 'starter-2',
                voice: { channelId: 'vc-1' },
                client: { music: { players: { fetch } } },
            });
            expect(
                await handler.getFailedChecks(
                    'guild-1',
                    memberInOtherVc,
                    componentInteraction,
                ),
            ).toEqual([Check.InSessionVoice]);

            fetch.mockResolvedValueOnce(null);
            expect(
                await new ButtonHandler()
                    .setChecks([Check.ActiveSession])
                    .getFailedChecks('guild-1', memberInOtherVc),
            ).toEqual([Check.ActiveSession]);
        });
    });

    describe('ChatInputCommandHandler', () => {
        it('validates SlashCommandBuilder + execute function requirements', () => {
            const cmd = new ChatInputCommandHandler();
            expect(cmd.validate()).toBe(false);

            cmd.setData(new SlashCommandBuilder().setName('ping').setDescription('pong'));
            expect(cmd.validate()).toBe(false);

            cmd.setExecute(vi.fn());
            expect(cmd.validate()).toBe(true);

            cmd.setData({ constructor: { name: 'OtherBuilder' } } as any);
            expect(cmd.validate()).toBe(false);
        });

        it('computes missing permissions for guild and DM contexts', () => {
            const cmd = new ChatInputCommandHandler().setPermissions({
                user: [PermissionsBitField.Flags.ManageGuild],
                bot: [PermissionsBitField.Flags.Connect],
            });

            const channelPermissions = {
                missing: vi.fn(() => ['ManageGuild']),
            };
            const appMissing = vi.fn(() => ['Connect']);
            const guildInteraction: any = {
                inGuild: () => true,
                member: makeGuildMember(),
                channel: {
                    permissionsFor: vi.fn(() => channelPermissions),
                },
                appPermissions: {
                    missing: appMissing,
                },
            };
            expect(cmd.getFailedPermissions(guildInteraction)).toEqual({
                user: ['ManageGuild'],
                bot: ['Connect'],
            });

            const dmInteraction: any = { inGuild: () => false };
            expect(cmd.getFailedPermissions(dmInteraction)).toEqual({
                user: ['ManageGuild'],
                bot: ['Connect'],
            });
        });

        it('handles permission checks and replies cleanly across user, bot view, bot default, DM, and success paths', async () => {
            const mockLocales = new Collection<string, unknown>();
            mockLocales.set('en', {
                DISCORD: {
                    INSUFFICIENT_PERMISSIONS: {
                        USER: 'User needs %1',
                        BOT: {
                            VIEW: 'Bot needs view/send',
                            DEFAULT: 'Bot needs %1',
                        },
                    },
                },
            });
            setLocales(mockLocales);
            data.guild = { get: vi.fn(async () => 'en') } as any;

            const cmd = new ChatInputCommandHandler().setPermissions({
                user: [PermissionsBitField.Flags.ManageGuild],
                bot: [PermissionsBitField.Flags.Speak],
            });

            const userMissingMock = vi.fn(() => ['ManageGuild']);
            const botMissingMock = vi.fn(() => []);
            const replyMock = vi.fn();
            const baseInteraction: any = {
                inGuild: () => true,
                guild: { id: 'g-1', client: {} },
                member: makeGuildMember(),
                channel: {
                    permissionsFor: () => ({ missing: userMissingMock }),
                },
                appPermissions: { missing: botMissingMock },
                replyHandler: { reply: replyMock },
            };

            expect(await cmd.handlePermissionsCheck(baseInteraction)).toEqual({
                type: 'user',
                count: 1,
            });
            expect(replyMock).toHaveBeenCalledWith(
                expect.stringContaining('ManageGuild'),
                { type: MessageOptionsBuilderType.Error },
            );

            userMissingMock.mockReturnValue([]);
            botMissingMock.mockReturnValue(['ViewChannel']);
            expect(await cmd.handlePermissionsCheck(baseInteraction)).toEqual({
                type: 'bot',
                count: 1,
            });
            expect(replyMock).toHaveBeenLastCalledWith(
                'Bot needs view/send',
                { type: MessageOptionsBuilderType.Error },
            );

            botMissingMock.mockReturnValue(['Speak']);
            expect(await cmd.handlePermissionsCheck(baseInteraction)).toEqual({
                type: 'bot',
                count: 1,
            });
            expect(replyMock).toHaveBeenLastCalledWith(
                expect.stringContaining('Speak'),
                { type: MessageOptionsBuilderType.Error },
            );

            botMissingMock.mockReturnValue([]);
            expect(await cmd.handlePermissionsCheck(baseInteraction)).toEqual({
                type: 'success',
                count: 0,
            });

            const dmInteraction: any = {
                inGuild: () => false,
                replyHandler: { reply: replyMock },
            };
            expect(await cmd.handlePermissionsCheck(dmInteraction)).toEqual({
                type: 'user',
                count: 1,
            });
        });

        it('handles DM bot view and bot default permission locale fallbacks', async () => {
            const mockLocales = new Collection<string, unknown>();
            mockLocales.set('en', {
                DISCORD: {
                    INSUFFICIENT_PERMISSIONS: {
                        USER: 'User needs %1',
                        BOT: {
                            VIEW: 'DM Bot view',
                            DEFAULT: 'DM Bot needs %1',
                        },
                    },
                },
            });
            setLocales(mockLocales);

            const replyMock = vi.fn();
            const dmInteraction: any = {
                inGuild: () => false,
                replyHandler: { reply: replyMock },
            };

            const viewCmd = new ChatInputCommandHandler().setPermissions({
                user: [],
                bot: [PermissionsBitField.Flags.SendMessages],
            });
            expect(await viewCmd.handlePermissionsCheck(dmInteraction)).toEqual({
                type: 'bot',
                count: 1,
            });
            expect(replyMock).toHaveBeenLastCalledWith('DM Bot view', {
                type: MessageOptionsBuilderType.Error,
            });

            const defaultCmd = new ChatInputCommandHandler().setPermissions({
                user: [],
                bot: [PermissionsBitField.Flags.Connect],
            });
            expect(
                await defaultCmd.handlePermissionsCheck(dmInteraction),
            ).toEqual({
                type: 'bot',
                count: 1,
            });
            expect(replyMock).toHaveBeenLastCalledWith(
                expect.stringContaining('Connect'),
                { type: MessageOptionsBuilderType.Error },
            );
        });
    });

    describe('EventHandler', () => {
        it('preserves once flag across setEvent and binds execute context on the typed handler', async () => {
            const evtSpy = vi.fn();
            const evt = new EventHandler()
                .setOnce(true)
                .setEvent('clientReady')
                .setExecute(function (this: unknown) {
                    evtSpy(this);
                });

            expect(evt.once).toBe(true);
            expect(evt.validate()).toBe(true);
            await evt.execute({} as any);
            expect(evtSpy).toHaveBeenCalledWith(evt);

            const prebound = new EventHandler()
                .setOnce(true)
                .setExecute(() => undefined)
                .setEvent('error');
            expect(prebound.once).toBe(true);
            expect(prebound.validate()).toBe(true);

            const emptyEvt = new EventHandler().setEvent('error');
            expect(emptyEvt.validate()).toBe(false);
        });
    });
});
