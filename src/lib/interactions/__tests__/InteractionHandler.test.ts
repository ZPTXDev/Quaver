import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { Collection } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggerMock } from '../../../../vitest.setup';
import { InteractionHandler } from '../InteractionHandler';

function createBaseInteraction(overrides: Record<string, any> = {}): any {
    return {
        user: { id: 'user-1' },
        guild: { id: 'guild-1', client: {} },
        isAnySelectMenu: () => false,
        isChannelSelectMenu: () => false,
        isMentionableSelectMenu: () => false,
        isRoleSelectMenu: () => false,
        isStringSelectMenu: () => false,
        isUserSelectMenu: () => false,
        isAutocomplete: () => false,
        isButton: () => false,
        isCommand: () => false,
        isChatInputCommand: () => false,
        isContextMenuCommand: () => false,
        isMessageContextMenuCommand: () => false,
        isUserContextMenuCommand: () => false,
        isModalSubmit: () => false,
        reply: vi.fn(async () => ({})),
        ...overrides,
    };
}

describe('InteractionHandler', () => {
    const tempDirs: string[] = [];

    beforeEach(() => {
        const col = new Collection<string, unknown>();
        col.set('en', {
            CHECK: { GUILD_ONLY: 'Guild only check' },
            DISCORD: { GENERIC_ERROR: 'Something went wrong' },
        });
        setLocales(col);
        data.guild = { get: vi.fn(async () => 'en') } as any;
    });

    afterEach(() => {
        data.guild = null as any;
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('loads .mjs handlers from directory while ignoring non-.mjs files', async () => {
        const base = mkdtempSync(join(tmpdir(), 'quaver-ih-'));
        tempDirs.push(base);
        const dir = join(base, 'buttons');
        mkdirSync(dir);
        writeFileSync(
            join(dir, 'confirm.mjs'),
            "export default { getFailedChecks: () => [], execute: () => 'ok' };",
        );
        writeFileSync(join(dir, 'ignored.txt'), 'ignored');

        const handler = new InteractionHandler({} as any);
        await handler.loadHandlers(
            pathToFileURL(join(base, 'entry.mjs')).href,
            ['buttons'],
            'buttons',
        );

        const execSpy = vi.fn();
        (handler as any).handlers.buttons.get('confirm').execute = execSpy;
        await handler.handle(
            createBaseInteraction({
                isButton: () => true,
                customId: 'confirm:extra',
                guild: null,
            }),
        );
        expect(execSpy).toHaveBeenCalledTimes(1);
    });

    it('classifies all 11 Discord interaction types and rejects unknown types', async () => {
        const ih = new InteractionHandler({} as any);
        const typeCases: Array<{
            overrides: Record<string, any>;
            expectedType: string;
        }> = [
            {
                overrides: {
                    isAnySelectMenu: () => true,
                    isChannelSelectMenu: () => true,
                    customId: 'c1',
                },
                expectedType: 'channelSelectMenus',
            },
            {
                overrides: {
                    isAnySelectMenu: () => true,
                    isMentionableSelectMenu: () => true,
                    customId: 'm1',
                },
                expectedType: 'mentionableSelectMenus',
            },
            {
                overrides: {
                    isAnySelectMenu: () => true,
                    isRoleSelectMenu: () => true,
                    customId: 'r1',
                },
                expectedType: 'roleSelectMenus',
            },
            {
                overrides: {
                    isAnySelectMenu: () => true,
                    isStringSelectMenu: () => true,
                    customId: 's1',
                },
                expectedType: 'stringSelectMenus',
            },
            {
                overrides: {
                    isAnySelectMenu: () => true,
                    isUserSelectMenu: () => true,
                    customId: 'u1',
                },
                expectedType: 'userSelectMenus',
            },
            {
                overrides: {
                    isAutocomplete: () => true,
                    commandName: 'play',
                    options: { data: [] },
                },
                expectedType: 'autocompletes',
            },
            {
                overrides: {
                    isButton: () => true,
                    customId: 'btn',
                },
                expectedType: 'buttons',
            },
            {
                overrides: {
                    isCommand: () => true,
                    isChatInputCommand: () => true,
                    commandName: 'play',
                    options: { data: [{ name: 'query', value: 'abc' }] },
                },
                expectedType: 'chatInputCommands',
            },
            {
                overrides: {
                    isCommand: () => true,
                    isContextMenuCommand: () => true,
                    isMessageContextMenuCommand: () => true,
                    commandName: 'msgCmd',
                    options: { data: [] },
                },
                expectedType: 'messageContextMenuCommands',
            },
            {
                overrides: {
                    isCommand: () => true,
                    isContextMenuCommand: () => true,
                    isUserContextMenuCommand: () => true,
                    commandName: 'userCmd',
                    options: { data: [] },
                },
                expectedType: 'userContextMenuCommands',
            },
            {
                overrides: {
                    isModalSubmit: () => true,
                    customId: 'modal:1',
                },
                expectedType: 'modalSubmits',
            },
        ];

        for (const item of typeCases) {
            await ih.handle(createBaseInteraction(item.overrides));
            expect(loggerMock.warn).toHaveBeenCalledWith(
                expect.stringContaining('No handler'),
            );
            vi.clearAllMocks();
        }

        await expect(ih.handle(createBaseInteraction())).rejects.toThrow(
            'Encountered an unknown interaction type.',
        );
    });

    it('handles failed checks and failed chat-input permissions before execution', async () => {
        const ih = new InteractionHandler({} as any);
        const execute = vi.fn();

        const btnHandler = {
            getFailedChecks: vi.fn(async () => ['CHECK.GUILD_ONLY']),
            isChatInputCommandHandler: () => false,
            execute,
        };
        (ih as any).handlers.buttons.set('stop', btnHandler);

        const dmBtn = createBaseInteraction({
            isButton: () => true,
            customId: 'stop:1',
            guild: null,
            channel: null,
        });
        await ih.handle(dmBtn);
        expect(execute).not.toHaveBeenCalled();
        expect(dmBtn.reply).toHaveBeenCalledTimes(1);

        const guildCmdHandler = {
            getFailedChecks: vi.fn(async () => []),
            isChatInputCommandHandler: () => true,
            handlePermissionsCheck: vi.fn(async () => ({
                type: 'user',
                count: 1,
            })),
            execute,
        };
        (ih as any).handlers.chatInputCommands.set('skip', guildCmdHandler);
        const cmd = createBaseInteraction({
            isCommand: () => true,
            isChatInputCommand: () => true,
            commandName: 'skip',
            options: { data: [{ name: 'amount', value: 2 }] },
            channel: { isThread: () => false },
        });
        await ih.handle(cmd);
        expect(execute).not.toHaveBeenCalled();
    });

    it('executes sync and async handlers and handles Error vs non-Error failures properly', async () => {
        const ih = new InteractionHandler({} as any);

        const syncExec = vi.fn();
        (ih as any).handlers.autocompletes.set('search', {
            execute: syncExec,
        });
        await ih.handle(
            createBaseInteraction({
                isAutocomplete: () => true,
                commandName: 'search',
                options: { data: [] },
            }),
        );
        expect(syncExec).toHaveBeenCalledTimes(1);

        (ih as any).handlers.autocompletes.set('searchErr', {
            execute: async () => {
                throw new Error('auto fail');
            },
        });
        await ih.handle(
            createBaseInteraction({
                isAutocomplete: () => true,
                commandName: 'searchErr',
                options: { data: [] },
            }),
        );
        expect(loggerMock.error).toHaveBeenCalled();

        (ih as any).handlers.buttons.set('boom', {
            getFailedChecks: vi.fn(async () => []),
            isChatInputCommandHandler: () => false,
            execute: async () => {
                throw new Error('handler exploded');
            },
        });
        const btn = createBaseInteraction({
            isButton: () => true,
            customId: 'boom:1',
            channel: { isThread: () => false },
        });
        await ih.handle(btn);
        expect(btn.reply).toHaveBeenCalledTimes(1);

        (ih as any).handlers.buttons.set('rawThrow', {
            getFailedChecks: vi.fn(async () => []),
            isChatInputCommandHandler: () => false,
            execute: () => {
                throw 'non-error';
            },
        });
        const rawBtn = createBaseInteraction({
            isButton: () => true,
            customId: 'rawThrow',
            channel: { isThread: () => false },
        });
        await ih.handle(rawBtn);
        expect(rawBtn.reply).not.toHaveBeenCalled();
    });

    it('builds EventHandler forwarding interactionCreate to handle', async () => {
        const ih = new InteractionHandler({} as any);
        const handleSpy = vi
            .spyOn(ih, 'handle')
            .mockResolvedValueOnce(undefined);
        const eventHandler = ih.getEventHandler();
        expect(eventHandler.validate()).toBe(true);

        const fakeInteraction: any = { id: 'int-1' };
        await eventHandler.execute(fakeInteraction);
        expect(handleSpy).toHaveBeenCalledWith(fakeInteraction);
    });

    it('awaits and catches rejections from bound async handlers created via setExecute', async () => {
        const { ChatInputCommandHandler } = await import('#src/lib/builders');
        const ih = new InteractionHandler({} as any);
        const cmdHandler = new ChatInputCommandHandler().setExecute(
            async (): Promise<void> => {
                await Promise.resolve();
                throw new Error('bound async failure');
            },
        );
        (ih as any).handlers.chatInputCommands.set('play', cmdHandler);

        const cmd = createBaseInteraction({
            isCommand: () => true,
            isChatInputCommand: () => true,
            inGuild: () => false,
            guild: null,
            commandName: 'play',
            options: { data: [] },
            channel: { isThread: () => false },
        });
        await ih.handle(cmd);
        expect(loggerMock.error).toHaveBeenCalledWith(
            expect.stringContaining('bound async failure'),
        );
        expect(cmd.reply).toHaveBeenCalledTimes(1);
    });
});
