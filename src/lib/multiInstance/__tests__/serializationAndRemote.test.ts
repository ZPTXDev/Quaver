import {
    ActionRowBuilder,
    ApplicationCommandOptionType,
    AttachmentBuilder,
    ChannelType,
    ComponentType,
    ContainerBuilder,
    ContainerComponent,
    Message,
    ModalBuilder,
    PermissionsBitField,
    TextDisplayBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { encodeInstanceId } from '../filename';
import { canBotConnectToChannel } from '../permissions';
import { asDataHandler, RemoteDataHandler } from '../RemoteDataHandler';
import {
    createRemoteInteraction,
    RemoteInteractionOptions,
    RemoteModalFields,
} from '../RemoteInteraction';
import {
    deserializeMessagePayload,
    normalizeAutocompleteChoices,
    serializeInteraction,
    serializeMessagePayload,
    serializeModal,
} from '../serialization';
import type { InteractionActionRequest, SerializedInteraction } from '../types';

import {
    buildMultiInstanceSocketUrl,
    isSecureOrLoopbackMultiInstanceUrl,
} from '../url';
import { shouldSecondaryForwardWebEvent } from '../webHelpers';

describe('multiInstance permissions, serialization, RemoteInteraction & RemoteDataHandler', () => {
    it('encodes distinct instance IDs without filename collisions and keeps hashed IDs disjoint from literal IDs', () => {
        expect(encodeInstanceId('instance-2')).toBe('instance-2');
        expect(encodeInstanceId('a.b')).not.toBe(encodeInstanceId('a_b'));
        expect(encodeInstanceId('a_b')).not.toBe(encodeInstanceId('a_5f_b'));

        const encodedBotA = encodeInstanceId('BotA');
        const encodedBotLower = encodeInstanceId('bota');
        expect(encodedBotA).toBe(encodedBotA.toLowerCase());
        expect(encodedBotA.toLowerCase()).not.toBe(
            encodedBotLower.toLowerCase(),
        );

        const longId = 'a'.repeat(65);
        const hashed = encodeInstanceId(longId);
        expect(hashed.length).toBeLessThanOrEqual(64);
        expect(hashed.startsWith('h.')).toBe(true);
        const digest = hashed.split('.').pop()!;
        const collidingLiteral = `${'a'.repeat(47)}-${digest}`;
        expect(encodeInstanceId(collidingLiteral)).not.toBe(hashed);

        expect(
            isSecureOrLoopbackMultiInstanceUrl('https://bot.example.com:3000'),
        ).toBe(true);
        expect(
            isSecureOrLoopbackMultiInstanceUrl('https://bot.example.com:3000/'),
        ).toBe(true);
        expect(
            isSecureOrLoopbackMultiInstanceUrl('http://localhost:3000'),
        ).toBe(true);
        expect(
            isSecureOrLoopbackMultiInstanceUrl('http://127.0.0.1:3000'),
        ).toBe(true);
        expect(isSecureOrLoopbackMultiInstanceUrl('http://[::1]:3000')).toBe(
            true,
        );
        expect(
            isSecureOrLoopbackMultiInstanceUrl('http://bot.example.com:3000'),
        ).toBe(false);
        expect(
            isSecureOrLoopbackMultiInstanceUrl(
                'http://localhost.evil.com:3000',
            ),
        ).toBe(false);
        expect(
            isSecureOrLoopbackMultiInstanceUrl(
                'https://bot.example.com:3000/prefix',
            ),
        ).toBe(false);
        expect(
            isSecureOrLoopbackMultiInstanceUrl(
                'https://bot.example.com:3000/?a=1',
            ),
        ).toBe(false);
        expect(
            isSecureOrLoopbackMultiInstanceUrl(
                'https://bot.example.com:3000/#x',
            ),
        ).toBe(false);
        expect(
            isSecureOrLoopbackMultiInstanceUrl(
                'https://user:pass@bot.example.com:3000',
            ),
        ).toBe(false);
        expect(
            buildMultiInstanceSocketUrl(
                'https://bot.example.com:3000/',
                '/multi-instance',
            ),
        ).toBe('https://bot.example.com:3000/multi-instance');
    });

    it('restricts secondary forwarded web events to explicit allowlists', () => {
        expect(shouldSecondaryForwardWebEvent('queueUpdate')).toBe(true);
        expect(shouldSecondaryForwardWebEvent('pauseUpdate')).toBe(true);
        expect(shouldSecondaryForwardWebEvent('stayFeatureUpdate')).toBe(true);
        expect(shouldSecondaryForwardWebEvent('autoPlayFeatureUpdate')).toBe(
            false,
        );
        expect(shouldSecondaryForwardWebEvent('arbitraryEvent')).toBe(false);
    });

    it('evaluates voice and stage channel connection permissions accurately', () => {
        const makeChannel = (
            type: ChannelType,
            flags: bigint[],
            isVoice = true,
        ): any => ({
            type,
            isVoiceBased: () => isVoice,
            permissionsFor: () => new PermissionsBitField(flags),
        });

        expect(canBotConnectToChannel(null, 'bot-1')).toBe(false);
        expect(
            canBotConnectToChannel(
                makeChannel(ChannelType.GuildText, [], false),
                'bot-1',
            ),
        ).toBe(false);
        expect(
            canBotConnectToChannel(
                makeChannel(ChannelType.GuildVoice, [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.Connect,
                    PermissionsBitField.Flags.Speak,
                ]),
                'bot-1',
            ),
        ).toBe(true);
        expect(
            canBotConnectToChannel(
                makeChannel(ChannelType.GuildVoice, [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.Connect,
                ]),
                'bot-1',
            ),
        ).toBe(false);
        expect(
            canBotConnectToChannel(
                makeChannel(ChannelType.GuildStageVoice, [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.Connect,
                    PermissionsBitField.Flags.Speak,
                    PermissionsBitField.Flags.RequestToSpeak,
                ]),
                'bot-1',
            ),
        ).toBe(false);
        expect(
            canBotConnectToChannel(
                makeChannel(ChannelType.GuildStageVoice, [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.Connect,
                    PermissionsBitField.StageModerator,
                ]),
                'bot-1',
            ),
        ).toBe(false);
        expect(
            canBotConnectToChannel(
                makeChannel(ChannelType.GuildStageVoice, [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.Connect,
                    PermissionsBitField.Flags.Speak,
                    PermissionsBitField.StageModerator,
                ]),
                'bot-1',
            ),
        ).toBe(true);
    });

    it('serializes interactions, Components V2 payloads, files, modals, and choices', () => {
        const container = new ContainerBuilder().addTextDisplayComponents(
            new TextDisplayBuilder().setContent('Hello world'),
        );
        const rawContainer = container.toJSON();

        const cmdInteraction: any = {
            id: 'inter-1',
            token: 'tok-1',
            applicationId: 'app-1',
            guildId: 'g-1',
            channelId: 'c-1',
            user: { id: 'u-1' },
            commandName: 'play',
            locale: 'en-US',
            guildLocale: 'en-US',
            createdTimestamp: 1000,
            replied: false,
            deferred: false,
            appPermissions: new PermissionsBitField([
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
            ]),
            memberPermissions: new PermissionsBitField([
                PermissionsBitField.Flags.ManageGuild,
            ]),
            options: {
                data: [
                    {
                        name: 'query',
                        type: ApplicationCommandOptionType.String,
                        value: 'never gonna give you up',
                    },
                    {
                        name: 'file',
                        type: ApplicationCommandOptionType.Attachment,
                        attachment: {
                            id: 'att-1',
                            name: 'queue.json',
                            url: 'https://cdn.example.com/queue.json',
                            proxyURL: 'https://media.example.com/queue.json',
                            size: 128,
                            contentType: 'application/json',
                        },
                    },
                ],
            },
            isChatInputCommand: () => true,
            isAutocomplete: () => false,
            isButton: () => false,
            isStringSelectMenu: () => false,
            isRoleSelectMenu: () => false,
            isModalSubmit: () => false,
        };
        const serializedCmd = serializeInteraction(cmdInteraction);
        expect(serializedCmd?.kind).toBe('chatInputCommand');
        expect(serializedCmd?.commandName).toBe('play');
        expect(serializedCmd?.options?.[1].attachment?.name).toBe('queue.json');

        const btnInteraction: any = {
            ...cmdInteraction,
            id: 'inter-2',
            customId: 'queue:next',
            message: {
                id: 'msg-1',
                channelId: 'c-1',
                guildId: 'g-1',
                interactionMetadata: { user: { id: 'u-1' } },
                components: [{ toJSON: () => rawContainer }],
            },
            isChatInputCommand: () => false,
            isButton: () => true,
        };
        const serializedBtn = serializeInteraction(btnInteraction);
        expect(serializedBtn?.kind).toBe('button');
        expect(serializedBtn?.message?.interactionMetadata?.user.id).toBe('u-1');
        expect(serializedBtn?.message?.components[0].type).toBe(
            ComponentType.Container,
        );

        const modalInteraction: any = {
            ...cmdInteraction,
            id: 'inter-3',
            customId: 'queue:goto',
            fields: { fields: new Map([['page', { value: '3' }]]) },
            isFromMessage: () => true,
            message: btnInteraction.message,
            isChatInputCommand: () => false,
            isModalSubmit: () => true,
        };
        const serializedModal = serializeInteraction(modalInteraction);
        expect(serializedModal?.kind).toBe('modalSubmit');
        expect(serializedModal?.fields).toEqual({ page: '3' });
        expect(serializedModal?.isFromMessage).toBe(true);

        const payload = serializeMessagePayload({
            content: 'Exported',
            components: [container],
            files: [
                new AttachmentBuilder(Buffer.from('{"tracks":[]}'), {
                    name: 'queue.json',
                }),
            ],
            flags: [32768],
            withResponse: true,
        });
        const restored = deserializeMessagePayload(payload);
        expect(restored.content).toBe('Exported');
        expect((restored.components as any[])[0].type).toBe(
            ComponentType.Container,
        );
        expect((restored.files as AttachmentBuilder[])[0]).toBeInstanceOf(
            AttachmentBuilder,
        );
        expect((restored.files as AttachmentBuilder[])[0].name).toBe(
            'queue.json',
        );

        const sampleModal = new ModalBuilder()
            .setCustomId('m-1')
            .setTitle('Title')
            .addComponents(
                new ActionRowBuilder<TextInputBuilder>().addComponents(
                    new TextInputBuilder()
                        .setCustomId('page')
                        .setLabel('Page')
                        .setStyle(TextInputStyle.Short),
                ),
            );
        const modalJson = serializeModal(sampleModal);
        expect(modalJson.custom_id).toBe('m-1');
        expect(
            normalizeAutocompleteChoices([{ name: 'Song', value: 'song' }]),
        ).toEqual([{ name: 'Song', value: 'song' }]);
    });

    it('reconstructs RemoteInteraction with ContainerComponent, Message proxy, options, fields, and RPC actions', async () => {
        const containerJson = new ContainerBuilder()
            .addTextDisplayComponents(
                new TextDisplayBuilder().setContent('Page 1'),
            )
            .toJSON();

        const serialized: SerializedInteraction = {
            id: 'inter-10',
            token: 'tok-10',
            applicationId: 'app-main',
            kind: 'button',
            guildId: 'g-1',
            channelId: 'c-1',
            userId: 'u-1',
            customId: 'queue:next',
            message: {
                id: 'msg-10',
                channelId: 'c-1',
                guildId: 'g-1',
                interactionMetadata: { user: { id: 'u-1' } },
                components: [containerJson],
            },
            appPermissionsBitfield: PermissionsBitField.Flags.SendMessages.toString(),
            memberPermissionsBitfield: PermissionsBitField.Flags.Connect.toString(),
            locale: 'en-US',
            guildLocale: 'en-US',
            createdTimestamp: 2000,
            replied: false,
            deferred: false,
        };

        const actions: InteractionActionRequest[] = [];
        const sendAction = vi.fn(async (req: InteractionActionRequest) => {
            actions.push(req);
            return {
                ok: true,
                replied: req.action === 'reply' || req.action === 'update',
                deferred:
                    req.action === 'deferReply' || req.action === 'deferUpdate',
                messageId: 'msg-reply-1',
                channelId: 'c-1',
                guildId: 'g-1',
            };
        });

        const remote: any = createRemoteInteraction(serialized, {
            client: { users: { cache: new Map() } } as any,
            guild: {
                channels: { cache: new Map() },
                roles: { cache: new Map() },
                members: { cache: new Map() },
            } as any,
            channel: { id: 'c-1' } as any,
            member: { id: 'u-1' } as any,
            user: { id: 'u-1' } as any,
            sendAction,
        });

        expect(remote.isButton()).toBe(true);
        expect(remote.isMessageComponent()).toBe(true);
        expect(remote.isRepliable()).toBe(true);
        expect(remote.isChatInputCommand()).toBe(false);
        expect(remote.message.components[0]).toBeInstanceOf(ContainerComponent);

        const replyMsg = await remote.reply({ content: 'ok', withResponse: true });
        expect(replyMsg).toBeInstanceOf(Message);
        expect(replyMsg.id).toBe('msg-reply-1');
        expect(remote.replied).toBe(true);

        await replyMsg.edit({ content: 'updated' });
        await remote.deferReply({ flags: [64] });
        await remote.editReply({ content: 'edited' });
        await remote.followUp({ content: 'follow' });
        await remote.update({ content: 'upd' });
        await remote.deferUpdate();
        await remote.deleteReply();
        const fetched = await remote.fetchReply();
        expect(fetched).toBeInstanceOf(Message);
        await remote.showModal(
            new ModalBuilder()
                .setCustomId('goto')
                .setTitle('Go to page')
                .addComponents(
                    new ActionRowBuilder<TextInputBuilder>().addComponents(
                        new TextInputBuilder()
                            .setCustomId('page')
                            .setLabel('Page')
                            .setStyle(TextInputStyle.Short),
                    ),
                ),
        );
        await remote.respond([{ name: 'Track', value: '1' }]);

        expect(actions.map((a) => a.action)).toEqual([
            'reply',
            'editMessage',
            'deferReply',
            'editReply',
            'followUp',
            'update',
            'deferUpdate',
            'deleteReply',
            'fetchReply',
            'showModal',
            'respond',
        ]);

        const opts = new RemoteInteractionOptions(
            [
                {
                    name: 'group',
                    type: ApplicationCommandOptionType.SubcommandGroup,
                    options: [
                        {
                            name: 'sub',
                            type: ApplicationCommandOptionType.Subcommand,
                            options: [
                                {
                                    name: 'query',
                                    type: ApplicationCommandOptionType.String,
                                    value: 'lofi',
                                    focused: true,
                                },
                                {
                                    name: 'count',
                                    type: ApplicationCommandOptionType.Integer,
                                    value: 5,
                                },
                                {
                                    name: 'flag',
                                    type: ApplicationCommandOptionType.Boolean,
                                    value: true,
                                },
                            ],
                        },
                    ],
                },
            ],
            null,
            { users: { cache: new Map() } } as any,
        );
        expect(opts.getSubcommandGroup()).toBe('group');
        expect(opts.getSubcommand()).toBe('sub');
        expect(opts.getString('query', true)).toBe('lofi');
        expect(opts.getInteger('count', true)).toBe(5);
        expect(opts.getBoolean('flag', true)).toBe(true);
        expect(opts.getFocused()).toBe('lofi');
        expect(opts.getFocused(true)).toEqual({
            name: 'query',
            value: 'lofi',
            focused: true,
        });
        expect(() => opts.getString('missing', true)).toThrow();

        const fields = new RemoteModalFields({ page: '4' });
        expect(fields.getTextInputValue('page')).toBe('4');
        expect(() => fields.getTextInputValue('missing')).toThrow();
    });

    it('proxies DataHandler operations cleanly via RemoteDataHandler', async () => {
        const store = new Map<string, unknown>();
        const remote = new RemoteDataHandler(async (req) => {
            const k = `${req.key}:${req.item}`;
            if (req.op === 'get') return { ok: true, value: store.get(k) };
            if (req.op === 'set') {
                store.set(k, req.value);
                return { ok: true, value: true };
            }
            if (req.op === 'unset') {
                return { ok: true, value: store.delete(k) };
            }
            return { ok: false, error: 'unsupported' };
        });

        const handler = asDataHandler(remote);
        expect(await handler.set('g-1', 'settings.locale', 'en')).toBe(true);
        expect(await handler.get<string>('g-1', 'settings.locale')).toBe('en');
        expect(await handler.unset('g-1', 'settings.locale')).toBe(true);
        expect(await handler.get<string>('g-1', 'settings.locale')).toBeUndefined();
        expect(() => handler.instance).toThrow();
    });
});
