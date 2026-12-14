import { data } from '#src/lib/data';
import { MessageFlags, PermissionsBitField } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    ForceType,
    MessageOptionsBuilderType,
    ReplyHandler,
} from '../ReplyHandler';

describe('ReplyHandler', () => {
    afterEach(() => {
        data.guild = null as any;
    });

    function createInteraction(overrides: Record<string, any> = {}): any {
        return {
            guild: { id: 'g-1', client: {} },
            channel: { isThread: () => false },
            appPermissions: new PermissionsBitField([
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
                PermissionsBitField.Flags.SendMessagesInThreads,
            ]),
            replied: false,
            deferred: false,
            isCommand: () => false,
            isModalSubmit: () => false,
            isFromMessage: () => false,
            deferReply: vi.fn(async (opts) => ({ deferred: opts })),
            reply: vi.fn(async (opts) => ({ replied: opts })),
            update: vi.fn(async (opts) => ({ updated: opts })),
            followUp: vi.fn(async (opts) => ({ followedUp: opts })),
            editReply: vi.fn(async (opts) => ({ edited: opts })),
            ...overrides,
        };
    }

    it('defers reply with ephemeral, silent, or empty flags depending on guild settings and context', async () => {
        data.guild = { get: vi.fn(async () => true) } as any;
        const interaction = createInteraction();
        const handler = new ReplyHandler(interaction);

        await handler.deferReply({ ephemeral: true });
        expect(interaction.deferReply).toHaveBeenLastCalledWith({
            flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
        });

        await handler.deferReply();
        expect(interaction.deferReply).toHaveBeenLastCalledWith({
            flags: [
                MessageFlags.IsComponentsV2,
                MessageFlags.SuppressNotifications,
            ],
        });

        data.guild = { get: vi.fn(async () => false) } as any;
        await handler.deferReply();
        expect(interaction.deferReply).toHaveBeenLastCalledWith({});

        const dmInteraction = createInteraction({ guild: null });
        await new ReplyHandler(dmInteraction).deferReply();
        expect(dmInteraction.deferReply).toHaveBeenLastCalledWith({});
    });

    it('swallows action failures in tryAction cleanly for Error and non-Error throws', async () => {
        const interaction = createInteraction({
            deferReply: vi
                .fn()
                .mockRejectedValueOnce(new Error('boom'))
                .mockRejectedValueOnce('raw fail'),
            guild: null,
        });
        const handler = new ReplyHandler(interaction);
        await expect(handler.deferReply()).resolves.toBeUndefined();
        await expect(handler.deferReply()).resolves.toBeUndefined();
    });

    it('sends initial replies respecting ephemeral, Error type, missing channel/thread permissions, and silentmessages', async () => {
        data.guild = { get: vi.fn(async () => true) } as any;
        const interaction = createInteraction();
        const handler = new ReplyHandler(interaction);

        await handler.reply('hello');
        expect(interaction.reply).toHaveBeenLastCalledWith(
            expect.objectContaining({
                allowedMentions: { parse: [] },
                withResponse: false,
                flags: [
                    MessageFlags.IsComponentsV2,
                    MessageFlags.SuppressNotifications,
                ],
            }),
        );

        await handler.reply('err', {
            type: MessageOptionsBuilderType.Error,
            withResponse: true,
        });
        expect(interaction.reply).toHaveBeenLastCalledWith(
            expect.objectContaining({
                withResponse: true,
                flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
            }),
        );

        const threadMissingPerm = createInteraction({
            channel: { isThread: () => true },
            appPermissions: new PermissionsBitField([
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
            ]),
        });
        await new ReplyHandler(threadMissingPerm).reply('thread');
        expect(threadMissingPerm.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
            }),
        );

        const missingAppPerms = createInteraction({ appPermissions: null });
        await new ReplyHandler(missingAppPerms).reply('no perms');
        expect(missingAppPerms.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
            }),
        );

        data.guild = { get: vi.fn(async () => false) } as any;
        await handler.reply('loud');
        expect(interaction.reply).toHaveBeenLastCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2],
            }),
        );

        const dmInteraction = createInteraction({ guild: null });
        await new ReplyHandler(dmInteraction).reply('dm');
        expect(dmInteraction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2],
            }),
        );
    });

    it('routes ForceType.Update, ForceType.FollowUp, and editReply branches properly', async () => {
        data.guild = { get: vi.fn(async () => true) } as any;
        const btnInteraction = createInteraction();
        const btnHandler = new ReplyHandler(btnInteraction);

        await btnHandler.reply('updated', { force: ForceType.Update });
        expect(btnInteraction.update).toHaveBeenCalledTimes(1);

        const modalFromMessage = createInteraction({
            isModalSubmit: () => true,
            isFromMessage: () => true,
        });
        await new ReplyHandler(modalFromMessage).reply('modal update', {
            force: ForceType.Update,
        });
        expect(modalFromMessage.update).toHaveBeenCalledTimes(1);

        const commandWithUpdate = createInteraction({
            isCommand: () => true,
        });
        await new ReplyHandler(commandWithUpdate).reply('fallback edit', {
            force: ForceType.Update,
        });
        expect(commandWithUpdate.update).not.toHaveBeenCalled();
        expect(commandWithUpdate.editReply).toHaveBeenCalledWith(
            expect.objectContaining({
                flags: [
                    MessageFlags.IsComponentsV2,
                    MessageFlags.SuppressNotifications,
                ],
            }),
        );

        await btnHandler.reply('follow up', {
            force: ForceType.FollowUp,
            ephemeral: true,
        });
        expect(btnInteraction.followUp).toHaveBeenLastCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
            }),
        );

        data.guild = { get: vi.fn(async () => false) } as any;
        await btnHandler.reply('loud follow up', { force: ForceType.FollowUp });
        expect(btnInteraction.followUp).toHaveBeenLastCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2],
            }),
        );

        const dmInteraction = createInteraction({
            guild: null,
            deferred: true,
        });
        const dmHandler = new ReplyHandler(dmInteraction);
        await dmHandler.reply('dm follow up', { force: ForceType.FollowUp });
        expect(dmInteraction.followUp).toHaveBeenCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2],
            }),
        );

        await dmHandler.reply('dm edit');
        expect(dmInteraction.editReply).toHaveBeenCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2],
            }),
        );

        data.guild = { get: vi.fn(async () => true) } as any;
        const deferredGuild = createInteraction({ deferred: true });
        await new ReplyHandler(deferredGuild).reply('silent edit');
        expect(deferredGuild.editReply).toHaveBeenCalledWith(
            expect.objectContaining({
                flags: [
                    MessageFlags.IsComponentsV2,
                    MessageFlags.SuppressNotifications,
                ],
            }),
        );

        data.guild = { get: vi.fn(async () => false) } as any;
        await new ReplyHandler(deferredGuild).reply('loud edit', {
            force: ForceType.Edit,
        });
        expect(deferredGuild.editReply).toHaveBeenLastCalledWith(
            expect.objectContaining({
                flags: [MessageFlags.IsComponentsV2],
            }),
        );
    });
});
