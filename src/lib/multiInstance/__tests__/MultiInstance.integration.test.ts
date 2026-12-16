import { ChatInputCommandHandler, ButtonHandler } from '#src/lib/builders';
import { data } from '#src/lib/data';
import { InteractionHandler } from '#src/lib/interactions/InteractionHandler';
import { setLocales } from '#src/lib/locales';
import {
    ChannelType,
    Collection,
    GuildMember,
    Message,
    PermissionsBitField,
} from 'discord.js';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SocketIOServer } from 'socket.io';
import { io as createClientSocket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import { MultiInstanceService } from '../MultiInstanceService';
import { MultiInstanceWorker } from '../MultiInstanceWorker';
import { asDataHandler, RemoteDataHandler } from '../RemoteDataHandler';

const SECRET = 'super-secret-multi-instance-token-1234567890';

function makeVoiceChannel(
    id: string,
    permsByBot: Record<string, bigint[]>,
): any {
    return {
        id,
        type: ChannelType.GuildVoice,
        isVoiceBased: () => true,
        permissionsFor: (botId: string) =>
            permsByBot[botId]
                ? new PermissionsBitField(permsByBot[botId])
                : null,
    };
}

function makeMember(userId: string, voiceChannelId: string | null): GuildMember {
    const member = Object.create(GuildMember.prototype);
    Object.defineProperties(member, {
        id: { value: userId, enumerable: true, configurable: true },
        user: {
            value: { id: userId, tag: `${userId}#0001` },
            enumerable: true,
            configurable: true,
        },
        voice: {
            value: { channelId: voiceChannelId },
            enumerable: true,
            configurable: true,
        },
    });
    return member as GuildMember;
}

function waitFor(
    predicate: () => boolean,
    timeoutMs = 5000,
): Promise<void> {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const interval = setInterval(() => {
            if (predicate()) {
                clearInterval(interval);
                resolve();
            } else if (Date.now() - start > timeoutMs) {
                clearInterval(interval);
                reject(new Error('Timed out waiting for condition'));
            }
        }, 20);
    });
}

describe('MultiInstanceService & MultiInstanceWorker end-to-end Socket.IO integration', () => {
    let httpServer: HttpServer;
    let ioServer: SocketIOServer;
    let baseUrl: string;
    const services: MultiInstanceService[] = [];
    const workers: MultiInstanceWorker[] = [];

    beforeEach(async () => {
        const col = new Collection<string, unknown>();
        col.set('en', {
            CHECK: {
                NO_FREE_INSTANCE:
                    'All Quaver instances in this server are currently busy or lack permission to join your voice channel.',
            },
            DISCORD: {
                GENERIC_ERROR: 'Generic error',
            },
        });
        setLocales(col);

        const guildStore = new Map<string, unknown>();
        data.guild = {
            get: vi.fn(async (k: string, item: string) =>
                guildStore.get(`${k}:${item}`),
            ),
            set: vi.fn(async (k: string, item: string, v: unknown) => {
                guildStore.set(`${k}:${item}`, v);
                return true;
            }),
            unset: vi.fn(async (k: string, item: string) =>
                guildStore.delete(`${k}:${item}`),
            ),
        } as any;

        httpServer = createServer();
        ioServer = new SocketIOServer(httpServer);
        await new Promise<void>((resolve) => {
            httpServer.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = httpServer.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(async () => {
        while (workers.length > 0) {
            workers.pop()!.disconnect();
        }
        while (services.length > 0) {
            services.pop()!.destroy();
        }
        await new Promise<void>((resolve) => ioServer.close(() => resolve()));
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        data.guild = null as any;
    });

    function createMockClient(opts: {
        botId: string;
        botTag: string;
        guilds: Map<string, any>;
        players?: Map<string, any>;
    }): any {
        const client: any = {
            user: { id: opts.botId, tag: opts.botTag },
            guilds: {
                cache: opts.guilds,
                fetch: vi.fn(async (id: string) => opts.guilds.get(id)),
            },
            users: {
                cache: new Map(),
                fetch: vi.fn(async (id: string) => ({ id, tag: `${id}#0001` })),
            },
            music: {
                players: {
                    cache: opts.players ?? new Map(),
                    fetch: vi.fn(async (id: string) =>
                        (opts.players ?? new Map()).get(id),
                    ),
                },
            },
        };
        client.interactionHandler = new InteractionHandler(client);
        return client;
    }

    it('rejects unauthorized sockets and routes sessions across main and multiple secondary instances per flowchart', async () => {
        const fullVoicePerms = [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.Speak,
        ];
        const vc1 = makeVoiceChannel('vc-1', {
            'bot-main': fullVoicePerms,
            'bot-2': fullVoicePerms,
            'bot-3': fullVoicePerms,
        });
        const vc2 = makeVoiceChannel('vc-2', {
            'bot-main': fullVoicePerms,
            'bot-2': [PermissionsBitField.Flags.ViewChannel],
            'bot-3': fullVoicePerms,
        });
        const vc3 = makeVoiceChannel('vc-3', {
            'bot-main': fullVoicePerms,
            'bot-2': fullVoicePerms,
            'bot-3': fullVoicePerms,
        });

        const mainGuildMembers = new Map<string, any>([
            ['bot-main', { id: 'bot-main', voice: { channelId: null } }],
            ['bot-2', { id: 'bot-2', voice: { channelId: null } }],
            ['bot-3', { id: 'bot-3', voice: { channelId: null } }],
        ]);
        const mainGuild: any = {
            id: 'g-1',
            channels: {
                cache: new Map([
                    ['vc-1', vc1],
                    ['vc-2', vc2],
                    ['vc-3', vc3],
                ]),
            },
            members: {
                cache: mainGuildMembers,
                me: mainGuildMembers.get('bot-main'),
            },
        };

        const mainPlayers = new Map<string, any>();
        const mainClient = createMockClient({
            botId: 'bot-main',
            botTag: 'QuaverMain#0001',
            guilds: new Map([['g-1', mainGuild]]),
            players: mainPlayers,
        });
        const service = new MultiInstanceService(ioServer, mainClient, {
            id: 'main',
            secret: SECRET,
            namespace: '/multi-instance',
        });
        services.push(service);

        const badSocket = createClientSocket(`${baseUrl}/multi-instance`, {
            auth: { secret: 'wrong-secret' },
            reconnection: false,
        });
        const authErr = await new Promise<Error>((resolve) => {
            badSocket.on('connect_error', (err) => resolve(err));
        });
        expect(authErr.message).toContain('Unauthorized');
        badSocket.disconnect();

        const sec2Client = createMockClient({
            botId: 'bot-2',
            botTag: 'Quaver2#0002',
            guilds: new Map([
                [
                    'g-1',
                    {
                        id: 'g-1',
                        channels: { cache: mainGuild.channels.cache },
                        members: {
                            cache: new Map(),
                            me: { voice: { channelId: null } },
                        },
                    },
                ],
            ]),
        });
        const sec3Client = createMockClient({
            botId: 'bot-3',
            botTag: 'Quaver3#0003',
            guilds: new Map([
                [
                    'g-1',
                    {
                        id: 'g-1',
                        channels: { cache: mainGuild.channels.cache },
                        members: {
                            cache: new Map(),
                            me: { voice: { channelId: null } },
                        },
                    },
                ],
            ]),
        });

        const worker2 = new MultiInstanceWorker(sec2Client, {
            id: 'instance-2',
            secret: SECRET,
            mainUrl: baseUrl,
            namespace: '/multi-instance',
        });
        const worker3 = new MultiInstanceWorker(sec3Client, {
            id: 'instance-3',
            secret: SECRET,
            mainUrl: baseUrl,
            namespace: '/multi-instance',
        });
        workers.push(worker2, worker3);
        worker2.connect();
        worker3.connect();

        await waitFor(() => service.getStatusSummary().length === 3);

        const makeCmd = (
            commandName: string,
            voiceChannelId: string | null,
        ): any => ({
            id: `cmd-${Math.random()}`,
            guild: mainGuild,
            guildId: 'g-1',
            channelId: 'tc-1',
            commandName,
            member: makeMember('u-1', voiceChannelId),
            user: { id: 'u-1' },
            isChatInputCommand: () => true,
            isCommand: () => true,
            isAutocomplete: () => false,
            isMessageComponent: () => false,
            isButton: () => false,
            isModalSubmit: () => false,
        });

        expect(await service.routeInteraction(makeCmd('ping', 'vc-1'))).toEqual({
            kind: 'local',
        });

        const mainPlayRoute = await service.routeInteraction(
            makeCmd('play', 'vc-1'),
        );
        expect(mainPlayRoute).toMatchObject({ kind: 'local' });
        expect(
            mainPlayRoute.kind === 'local' ? mainPlayRoute.allocationId : '',
        ).toBeTruthy();

        mainPlayers.set('g-1', { voice: { channelId: 'vc-1' } });
        mainGuildMembers.get('bot-main').voice.channelId = 'vc-1';

        expect(await service.routeInteraction(makeCmd('skip', 'vc-1'))).toEqual({
            kind: 'local',
        });

        expect(await service.routeInteraction(makeCmd('play', 'vc-2'))).toEqual({
            kind: 'remote',
            instanceId: 'instance-3',
        });

        expect(await service.routeInteraction(makeCmd('play', 'vc-3'))).toEqual({
            kind: 'remote',
            instanceId: 'instance-2',
        });

        worker2.reportVoiceState('g-1', 'vc-3');
        worker3.reportVoiceState('g-1', 'vc-2');
        await waitFor(() => {
            const summary = service.getStatusSummary();
            return (
                summary.find((s) => s.instanceId === 'instance-2')
                    ?.activeSessions === 1 &&
                summary.find((s) => s.instanceId === 'instance-3')
                    ?.activeSessions === 1
            );
        });

        expect(await service.routeInteraction(makeCmd('skip', 'vc-3'))).toEqual({
            kind: 'remote',
            instanceId: 'instance-2',
        });
        expect(await service.routeInteraction(makeCmd('queue', 'vc-2'))).toEqual(
            {
                kind: 'remote',
                instanceId: 'instance-3',
            },
        );

        const vc4 = makeVoiceChannel('vc-4', {
            'bot-main': fullVoicePerms,
            'bot-2': fullVoicePerms,
            'bot-3': fullVoicePerms,
        });
        mainGuild.channels.cache.set('vc-4', vc4);
        expect(await service.routeInteraction(makeCmd('play', 'vc-4'))).toEqual({
            kind: 'error',
            localeKey: 'CHECK.NO_FREE_INSTANCE',
        });
    });

    it('dispatches commands & message-owned components end-to-end with ReplyHandler, RemoteDataHandler, smartQueue sync, and web broadcast', async () => {
        testSettings.features.web.enabled = true;
        const fullVoicePerms = [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.Speak,
        ];
        const vc2 = makeVoiceChannel('vc-2', {
            'bot-main': fullVoicePerms,
            'bot-2': fullVoicePerms,
        });
        const memberU1 = makeMember('u-1', 'vc-2');

        const mainGuild: any = {
            id: 'g-1',
            channels: { cache: new Map([['vc-2', vc2]]) },
            members: {
                cache: new Map<string, any>([
                    ['bot-main', { id: 'bot-main', voice: { channelId: 'vc-1' } }],
                    ['bot-2', { id: 'bot-2', voice: { channelId: null } }],
                    ['u-1', memberU1],
                ]),
                me: { id: 'bot-main', voice: { channelId: 'vc-1' } },
            },
        };

        const mainPlayers = new Map<string, any>([
            ['g-1', { voice: { channelId: 'vc-1' } }],
        ]);
        const mainClient = createMockClient({
            botId: 'bot-main',
            botTag: 'QuaverMain#0001',
            guilds: new Map([['g-1', mainGuild]]),
            players: mainPlayers,
        });
        const service = new MultiInstanceService(ioServer, mainClient, {
            id: 'main',
            secret: SECRET,
            namespace: '/multi-instance',
        });
        mainClient.multiInstanceService = service;
        services.push(service);

        const setAlternate = vi.fn();
        const sec2Players = new Map<string, any>([
            ['g-1', { voice: { channelId: 'vc-2' }, setAlternate }],
        ]);
        const mockTextChannel = {
            id: 'tc-1',
            isThread: () => false,
            permissionsFor: () =>
                new PermissionsBitField([
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.SendMessages,
                ]),
        };
        const sec2Guild: any = {
            id: 'g-1',
            channels: {
                cache: new Map<string, any>([
                    ['tc-1', mockTextChannel],
                    ['vc-2', vc2],
                ]),
                fetch: vi.fn(async () => mockTextChannel),
            },
            members: {
                cache: new Map([['u-1', memberU1]]),
                fetch: vi.fn(async () => memberU1),
                me: { id: 'bot-2', voice: { channelId: 'vc-2' } },
            },
        };
        const sec2Client = createMockClient({
            botId: 'bot-2',
            botTag: 'Quaver2#0002',
            guilds: new Map([['g-1', sec2Guild]]),
            players: sec2Players,
        });

        const executedCommands: string[] = [];
        const executedButtons: string[] = [];

        const skipCmd = new ChatInputCommandHandler().setExecute(
            async (interaction) => {
                executedCommands.push(interaction.commandName);
                await interaction.replyHandler.reply('Skipped on instance-2', {
                    withResponse: true,
                });
            },
        );
        const cancelBtn = new ButtonHandler().setExecute(async (interaction) => {
            executedButtons.push(interaction.customId);
            await interaction.replyHandler.reply('Canceled on instance-2');
        });
        sec2Client.interactionHandler.handlers.chatInputCommands.set(
            'skip',
            skipCmd,
        );
        sec2Client.interactionHandler.handlers.buttons.set('cancel', cancelBtn);

        const worker2 = new MultiInstanceWorker(sec2Client, {
            id: 'instance-2',
            secret: SECRET,
            mainUrl: baseUrl,
            namespace: '/multi-instance',
        });
        sec2Client.multiInstanceWorker = worker2;
        workers.push(worker2);
        worker2.connect();

        await waitFor(() => service.getStatusSummary().length === 2);

        const realReply = vi.fn(async () => {
            const msg = Object.create(Message.prototype) as Record<
                string,
                unknown
            >;
            msg.id = 'msg-from-sec2';
            msg.channelId = 'tc-1';
            msg.guildId = 'g-1';
            return msg as unknown as Message;
        });
        const realInteraction: any = {
            id: 'inter-live-1',
            token: 'tok-live-1',
            applicationId: 'app-main',
            client: mainClient,
            guild: mainGuild,
            guildId: 'g-1',
            channelId: 'tc-1',
            commandName: 'skip',
            member: memberU1,
            user: { id: 'u-1' },
            locale: 'en-US',
            guildLocale: 'en-US',
            createdTimestamp: Date.now(),
            replied: false,
            deferred: false,
            appPermissions: new PermissionsBitField([
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
            ]),
            memberPermissions: new PermissionsBitField([]),
            options: { data: [] },
            reply: realReply,
            isChatInputCommand: () => true,
            isCommand: () => true,
            isContextMenuCommand: () => false,
            isMessageContextMenuCommand: () => false,
            isUserContextMenuCommand: () => false,
            isAutocomplete: () => false,
            isButton: () => false,
            isAnySelectMenu: () => false,
            isChannelSelectMenu: () => false,
            isMentionableSelectMenu: () => false,
            isUserSelectMenu: () => false,
            isStringSelectMenu: () => false,
            isRoleSelectMenu: () => false,
            isModalSubmit: () => false,
            isMessageComponent: () => false,
        };

        await mainClient.interactionHandler.handle(realInteraction);
        await waitFor(
            () =>
                executedCommands.length === 1 &&
                realReply.mock.calls.length === 1,
        );
        expect(executedCommands).toEqual(['skip']);
        expect(realReply).toHaveBeenCalledTimes(1);

        const cancelReply = vi.fn(async () => undefined);
        const btnInteraction: any = {
            id: 'inter-btn-1',
            token: 'tok-btn-1',
            applicationId: 'app-main',
            client: mainClient,
            guild: mainGuild,
            guildId: 'g-1',
            channelId: 'tc-1',
            customId: 'cancel',
            member: makeMember('u-1', null),
            user: { id: 'u-1' },
            message: {
                id: 'msg-from-sec2',
                channelId: 'tc-1',
                guildId: 'g-1',
                interactionMetadata: { user: { id: 'u-1' } },
                components: [],
            },
            locale: 'en-US',
            guildLocale: 'en-US',
            createdTimestamp: Date.now(),
            replied: false,
            deferred: false,
            appPermissions: new PermissionsBitField([
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
            ]),
            memberPermissions: new PermissionsBitField([]),
            reply: cancelReply,
            isChatInputCommand: () => false,
            isCommand: () => false,
            isContextMenuCommand: () => false,
            isMessageContextMenuCommand: () => false,
            isUserContextMenuCommand: () => false,
            isAutocomplete: () => false,
            isButton: () => true,
            isAnySelectMenu: () => false,
            isChannelSelectMenu: () => false,
            isMentionableSelectMenu: () => false,
            isUserSelectMenu: () => false,
            isStringSelectMenu: () => false,
            isRoleSelectMenu: () => false,
            isModalSubmit: () => false,
            isMessageComponent: () => true,
        };

        await mainClient.interactionHandler.handle(btnInteraction);
        await waitFor(
            () =>
                executedButtons.length === 1 &&
                cancelReply.mock.calls.length === 1,
        );
        expect(executedButtons).toEqual(['cancel']);
        expect(cancelReply).toHaveBeenCalledTimes(1);

        const { searchState } = await import('#src/lib/state');
        searchState['msg-main-search'] = {
            pages: [],
            timeout: setTimeout(() => undefined, 60_000),
            selected: [],
        };
        const mainSearchSelect: any = {
            ...btnInteraction,
            id: 'inter-search-main',
            customId: 'search',
            member: makeMember('u-1', 'vc-2'),
            message: {
                id: 'msg-main-search',
                channelId: 'tc-1',
                guildId: 'g-1',
                interactionMetadata: { user: { id: 'u-1' } },
                components: [],
            },
        };
        expect(await service.routeInteraction(mainSearchSelect)).toEqual({
            kind: 'local',
        });
        clearTimeout(searchState['msg-main-search'].timeout);
        delete searchState['msg-main-search'];

        const remoteData = asDataHandler(
            new RemoteDataHandler((req) => worker2.sendDataProxyRequest(req)),
        );
        expect(await remoteData.set('g-1', 'settings.locale', 'en')).toBe(true);
        expect(await remoteData.get<string>('g-1', 'settings.locale')).toBe(
            'en',
        );
        expect(await remoteData.unset('g-1', 'settings.locale')).toBe(true);

        service.broadcastSmartQueueUpdate('g-1', true);
        await waitFor(() => setAlternate.mock.calls.length === 1);
        expect(setAlternate).toHaveBeenCalledWith(true, undefined, true);

        expect(await worker2.waitUntilReady(1000)).toBe(true);
    });

    it('supports multi-instance web discovery, secondary player proxy, room-isolated events, and add routing', async () => {
        testSettings.features.web.enabled = true;
        const fullVoicePerms = [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.Speak,
        ];
        const vc1 = {
            ...makeVoiceChannel('vc-1', {
                'bot-main': fullVoicePerms,
                'bot-2': fullVoicePerms,
            }),
            name: 'Music 1',
        };
        const vc2 = {
            ...makeVoiceChannel('vc-2', {
                'bot-main': fullVoicePerms,
                'bot-2': fullVoicePerms,
            }),
            name: 'Music 2',
        };
        const vc3 = {
            ...makeVoiceChannel('vc-3', {
                'bot-main': fullVoicePerms,
                'bot-2': fullVoicePerms,
            }),
            name: 'Music 3',
        };

        const mainGuild: any = {
            id: 'g-1',
            channels: {
                cache: new Map<string, any>([
                    ['vc-1', vc1],
                    ['vc-2', vc2],
                    ['vc-3', vc3],
                ]),
            },
            voiceStates: {
                cache: new Map<string, any>([
                    ['u-in-vc2', { channelId: 'vc-2' }],
                    ['u-in-vc1', { channelId: 'vc-1' }],
                ]),
            },
            members: {
                cache: new Map<string, any>([
                    ['bot-main', { id: 'bot-main', voice: { channelId: 'vc-1', channel: vc1 } }],
                    ['bot-2', { id: 'bot-2', voice: { channelId: 'vc-2', channel: vc2 } }],
                ]),
                me: { id: 'bot-main', voice: { channelId: 'vc-1', channel: vc1 } },
            },
        };
        const mainPlayer: any = {
            voice: { channelId: 'vc-1' },
            queue: {
                current: { info: { title: 'Main Track', length: 180000 }, requesterId: 'u-1' },
                tracks: [],
                loop: { type: 0 },
                channel: { name: 'music-1' },
            },
            volume: 100,
            memory: { shuffle: false, bassboost: false, nightcore: false, skip: null },
            paused: false,
            playing: true,
            position: 5000,
            timeout: { standard: null, pause: null, end: 0 },
            sessionLogs: [],
        };
        const mainClient = createMockClient({
            botId: 'bot-main',
            botTag: 'QuaverMain#0001',
            guilds: new Map([['g-1', mainGuild]]),
            players: new Map([['g-1', mainPlayer]]),
        });
        const service = new MultiInstanceService(ioServer, mainClient, {
            id: 'main',
            secret: SECRET,
            namespace: '/multi-instance',
        });
        services.push(service);

        const sec2Guild: any = {
            id: 'g-1',
            channels: { cache: new Map<string, any>([['vc-2', vc2]]) },
            members: {
                cache: new Map(),
                me: { id: 'bot-2', voice: { channelId: 'vc-2', channel: vc2 } },
            },
        };
        const sec2Player: any = {
            voice: { channelId: 'vc-2' },
            queue: {
                current: { info: { title: 'Secondary Track', length: 240000 }, requesterId: 'u-2' },
                tracks: [],
                loop: { type: 1 },
                channel: { name: 'music-2' },
            },
            volume: 75,
            memory: { shuffle: true, bassboost: false, nightcore: true, skip: null },
            paused: false,
            playing: true,
            position: 12000,
            timeout: { standard: null, pause: null, end: 0 },
            sessionLogs: [],
        };
        const sec2PlayersMap = new Map<string, any>([['g-1', sec2Player]]);
        const sec2Client = createMockClient({
            botId: 'bot-2',
            botTag: 'Quaver2#0002',
            guilds: new Map([['g-1', sec2Guild]]),
            players: sec2PlayersMap,
        });
        sec2Client.music.players.fetch = vi.fn(async (id: string) =>
            sec2PlayersMap.get(id),
        );

        const worker2 = new MultiInstanceWorker(sec2Client, {
            id: 'instance-2',
            secret: SECRET,
            mainUrl: baseUrl,
            namespace: '/multi-instance',
        });
        workers.push(worker2);
        worker2.connect();
        await waitFor(() => worker2.isReady);

        const instancesForVc2User = await service.getGuildInstances(
            'g-1',
            'u-in-vc2',
        );
        expect(instancesForVc2User.recommendedInstanceId).toBe('instance-2');
        expect(instancesForVc2User.instances).toHaveLength(2);
        expect(
            instancesForVc2User.instances.find(
                (i) => i.instanceId === 'instance-2',
            ),
        ).toMatchObject({
            botUserId: 'bot-2',
            botTag: 'Quaver2#0002',
            role: 'secondary',
            idle: false,
            track: 'Secondary Track',
            channelId: 'vc-2',
            channelName: 'Music 2',
        });

        const instancesForVc1User = await service.getGuildInstances(
            'g-1',
            'u-in-vc1',
        );
        expect(instancesForVc1User.recommendedInstanceId).toBe('main');

        const remotePlayerRes = await service.requestSecondaryPlayer(
            'instance-2',
            'g-1',
        );
        expect(remotePlayerRes.ok).toBe(true);
        expect(remotePlayerRes.player).toMatchObject({
            instanceId: 'instance-2',
            botUserId: 'bot-2',
            volume: 75,
            loop: 1,
            shuffle: true,
            channel: 'Music 2',
        });

        const addInVc2 = await service.resolveWebAddInstance(
            mainGuild,
            'vc-2',
            'main',
        );
        expect(addInVc2?.instanceId).toBe('instance-2');

        const addInVc3AllBusy = await service.resolveWebAddInstance(
            mainGuild,
            'vc-3',
        );
        expect(addInVc3AllBusy).toBeNull();

        ioServer.on('connection', (sock) => {
            const target = sock.handshake.auth?.room as string | undefined;
            if (target) {
                sock.join('guild:g-1');
                sock.join(target);
            }
        });

        const mainViewer = createClientSocket(baseUrl, {
            auth: { room: 'guild:g-1:main' },
        });
        const secViewer = createClientSocket(baseUrl, {
            auth: { room: 'guild:g-1:instance-2' },
        });
        try {
            const mainPauseEvents: boolean[] = [];
            const secPauseEvents: boolean[] = [];
            const mainStayEvents: unknown[] = [];
            const secStayEvents: unknown[] = [];
            mainViewer.on('pauseUpdate', (v: boolean) => mainPauseEvents.push(v));
            secViewer.on('pauseUpdate', (v: boolean) => secPauseEvents.push(v));
            mainViewer.on('stayFeatureUpdate', (v: unknown) =>
                mainStayEvents.push(v),
            );
            secViewer.on('stayFeatureUpdate', (v: unknown) =>
                secStayEvents.push(v),
            );

            await waitFor(
                () =>
                    (ioServer.sockets.adapter.rooms.get('guild:g-1:main')?.size ??
                        0) === 1 &&
                    (ioServer.sockets.adapter.rooms.get('guild:g-1:instance-2')
                        ?.size ?? 0) === 1,
            );

            worker2.forwardWebUpdate('g-1', 'pauseUpdate', [true]);
            worker2.forwardWebUpdate('g-1', 'stayFeatureUpdate', [
                { enabled: true },
            ]);

            await waitFor(
                () =>
                    secPauseEvents.length === 1 &&
                    mainStayEvents.length === 1 &&
                    secStayEvents.length === 1,
            );
            expect(secPauseEvents).toEqual([true]);
            expect(mainPauseEvents).toEqual([]);
            expect(mainStayEvents).toEqual([{ enabled: true }]);
            expect(secStayEvents).toEqual([{ enabled: true }]);
        } finally {
            mainViewer.disconnect();
            secViewer.disconnect();
        }
    });

    it('reuses existing channel allocation on concurrent requests, verifies confirmWebAllocation, and fires onReadyOnce on registration', async () => {
        const fullVoicePerms = [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.Speak,
            PermissionsBitField.Flags.SendMessages,
        ];
        const noSendPerms = [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.Speak,
        ];
        const vcFree = makeVoiceChannel('vc-free', {
            'bot-main': [],
            'bot-2': fullVoicePerms,
            'bot-3': fullVoicePerms,
        });
        const vcNoSend = makeVoiceChannel('vc-nosend', {
            'bot-main': [],
            'bot-2': noSendPerms,
            'bot-3': noSendPerms,
        });
        const mainGuild: any = {
            id: 'g-race',
            channels: {
                cache: new Map([
                    ['vc-free', vcFree],
                    ['vc-nosend', vcNoSend],
                ]),
            },
            members: {
                cache: new Map<string, any>([
                    ['bot-main', { id: 'bot-main', voice: { channelId: 'vc-busy' } }],
                ]),
                me: { id: 'bot-main', voice: { channelId: 'vc-busy' } },
            },
        };
        const mainClient = createMockClient({
            botId: 'bot-main',
            botTag: 'QuaverMain#0001',
            guilds: new Map([['g-race', mainGuild]]),
            players: new Map([['g-race', { voice: { channelId: 'vc-busy' } }]]),
        });
        const service = new MultiInstanceService(ioServer, mainClient, {
            id: 'main',
            secret: SECRET,
            namespace: '/multi-instance',
        });
        services.push(service);

        const makeSec = (id: string, botId: string): MultiInstanceWorker => {
            const g: any = {
                id: 'g-race',
                channels: {
                    cache: new Map([
                        ['vc-free', vcFree],
                        ['vc-nosend', vcNoSend],
                    ]),
                },
                members: { cache: new Map(), me: { id: botId, voice: { channelId: null } } },
            };
            const c = createMockClient({
                botId,
                botTag: `${id}#0001`,
                guilds: new Map([['g-race', g]]),
            });
            const w = new MultiInstanceWorker(c, {
                id,
                secret: SECRET,
                mainUrl: baseUrl,
                namespace: '/multi-instance',
            });
            workers.push(w);
            return w;
        };

        const worker2 = makeSec('instance-2', 'bot-2');
        const worker3 = makeSec('instance-3', 'bot-3');

        let readyCallbackFired = false;
        worker2.onReadyOnce((): void => {
            readyCallbackFired = true;
        });

        worker2.connect();
        worker3.connect();
        await waitFor(() => worker2.isReady && worker3.isReady);
        expect(readyCallbackFired).toBe(true);
        expect(service.hasSecondaryInstanceInGuild('instance-2', 'g-race')).toBe(
            true,
        );
        expect(
            service.hasSecondaryInstanceInGuild('instance-2', 'g-other'),
        ).toBe(false);
        expect(
            await service.resolveWebAddInstance(mainGuild, 'vc-nosend'),
        ).toBeNull();

        const [first, second] = await Promise.all([
            service.resolveWebAddInstance(mainGuild, 'vc-free'),
            service.resolveWebAddInstance(mainGuild, 'vc-free'),
        ]);
        expect(first).not.toBeNull();
        expect(second).not.toBeNull();
        expect(first!.instanceId).toBe(second!.instanceId);
        expect(first!.allocationId).not.toBe('');
        expect(second!.allocationId).not.toBe('');
        expect(first!.allocationId).not.toBe(second!.allocationId);

        const ownerWorker =
            first!.instanceId === 'instance-2' ? worker2 : worker3;
        expect(
            await ownerWorker.confirmWebAllocation('g-race', first!.allocationId),
        ).toBe(true);
        expect(
            await ownerWorker.confirmWebAllocation(
                'g-race',
                second!.allocationId,
                { commit: true },
            ),
        ).toBe(true);

        // Releasing first keeps second's co-owned lease active
        service.releaseWebAllocation(
            first!.instanceId,
            'g-race',
            first!.allocationId,
        );
        expect(
            await ownerWorker.confirmWebAllocation('g-race', first!.allocationId),
        ).toBe(false);
        expect(
            await ownerWorker.confirmWebAllocation(
                'g-race',
                second!.allocationId,
            ),
        ).toBe(true);

        service.releaseWebAllocation(
            second!.instanceId,
            'g-race',
            second!.allocationId,
        );
        expect(
            await ownerWorker.confirmWebAllocation(
                'g-race',
                second!.allocationId,
            ),
        ).toBe(false);
    });

    it('enforces worker auth/data scoping, rejects duplicate/hijack registration, reserves main on concurrent adds, and handles smartQueue sync safely', async () => {
        const fullPerms = [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.Speak,
            PermissionsBitField.Flags.SendMessages,
        ];
        const vc1 = makeVoiceChannel('vc-1', {
            'bot-main': fullPerms,
            'bot-2': fullPerms,
        });
        const vc2 = makeVoiceChannel('vc-2', {
            'bot-main': fullPerms,
            'bot-2': fullPerms,
        });
        const mainGuild: any = {
            id: 'g-sec',
            channels: {
                cache: new Map([
                    ['vc-1', vc1],
                    ['vc-2', vc2],
                ]),
            },
            members: {
                cache: new Map<string, any>([
                    ['bot-main', { id: 'bot-main', voice: { channelId: null } }],
                    ['bot-2', { id: 'bot-2', voice: { channelId: null } }],
                ]),
                me: { id: 'bot-main', voice: { channelId: null } },
            },
        };
        const mainClient = createMockClient({
            botId: 'bot-main',
            botTag: 'QuaverMain#0001',
            guilds: new Map([['g-sec', mainGuild]]),
        });
        const service = new MultiInstanceService(ioServer, mainClient, {
            id: 'main',
            secret: SECRET,
            namespace: '/multi-instance',
        });
        services.push(service);

        // Non-loopback HTTP mainUrl must be rejected before connecting
        const insecureWorker = new MultiInstanceWorker(
            createMockClient({
                botId: 'bot-x',
                botTag: 'Insecure#0001',
                guilds: new Map(),
            }),
            {
                id: 'insecure-1',
                secret: SECRET,
                mainUrl: 'http://remote.example.com:3000',
                namespace: '/multi-instance',
            },
        );
        expect(() => insecureWorker.connect()).toThrow(/https:\/\//);

        // Unregistered authenticated socket must be denied data proxy & interaction actions
        const unregSocket = createClientSocket(`${baseUrl}/multi-instance`, {
            auth: { secret: SECRET },
            reconnection: false,
        });
        try {
            await new Promise<void>((resolve) =>
                unregSocket.on('connect', () => resolve()),
            );
            const unregDataRes = await new Promise<any>((resolve) =>
                unregSocket.emit(
                    'data:request',
                    { op: 'get', key: 'g-sec', item: 'settings.locale' },
                    (res: any) => resolve(res),
                ),
            );
            expect(unregDataRes.ok).toBe(false);

            const unregActionRes = await new Promise<any>((resolve) =>
                unregSocket.emit(
                    'interaction:action',
                    { interactionId: 'any-id', action: 'deferReply' },
                    (res: any) => resolve(res),
                ),
            );
            expect(unregActionRes.ok).toBe(false);
        } finally {
            unregSocket.disconnect();
        }

        // Register legitimate worker2 in g-sec
        let rejectFirstSmartQueue: ((err: Error) => void) | null = null;
        const appliedOrders: boolean[] = [];
        const setAlternate = vi.fn(async (enabled: boolean) => {
            if (enabled === true && appliedOrders.length === 0) {
                await new Promise<void>((_, reject) => {
                    rejectFirstSmartQueue = reject;
                });
            }
            appliedOrders.push(enabled);
        });
        const sec2Client = createMockClient({
            botId: 'bot-2',
            botTag: 'Quaver2#0002',
            guilds: new Map([
                [
                    'g-sec',
                    {
                        id: 'g-sec',
                        channels: { cache: mainGuild.channels.cache },
                        members: {
                            cache: new Map(),
                            me: { id: 'bot-2', voice: { channelId: null } },
                        },
                    },
                ],
            ]),
            players: new Map([['g-sec', { voice: { channelId: null }, setAlternate }]]),
        });
        const worker2 = new MultiInstanceWorker(sec2Client, {
            id: 'instance-2',
            secret: SECRET,
            mainUrl: baseUrl,
            namespace: '/multi-instance',
        });
        workers.push(worker2);
        worker2.connect();
        await waitFor(() => worker2.isReady);

        // Duplicate live registration for 'instance-2' must be rejected without kicking worker2
        const dupSocket = createClientSocket(`${baseUrl}/multi-instance`, {
            auth: { secret: SECRET },
            reconnection: false,
        });
        try {
            await new Promise<void>((resolve) =>
                dupSocket.on('connect', () => resolve()),
            );
            const dupAck = await new Promise<any>((resolve) =>
                dupSocket.emit(
                    'instance:register',
                    {
                        instanceId: 'instance-2',
                        botUserId: 'bot-hijack',
                        botTag: 'Hijack#9999',
                        guildIds: ['g-sec'],
                        voiceChannels: {},
                    },
                    (res: any) => resolve(res),
                ),
            );
            expect(dupAck.ok).toBe(false);
            expect(worker2.isReady).toBe(true);
        } finally {
            dupSocket.disconnect();
        }

        // Data proxy denies guilds worker2 does not belong to and denies features.* writes
        const remoteData = asDataHandler(
            new RemoteDataHandler((req) => worker2.sendDataProxyRequest(req)),
        );
        await expect(
            remoteData.get('g-other-guild', 'settings.locale'),
        ).rejects.toThrow(/access/i);
        await expect(
            remoteData.set('g-sec', 'features.stay.whitelisted', true),
        ).rejects.toThrow(/Disallowed/i);
        await expect(
            remoteData.set('g-sec', 'settings.__proto__.polluted', true),
        ).rejects.toThrow(/Disallowed/i);

        // Concurrent web adds for two different channels reserve main for vc-1 and route vc-2 to instance-2
        const addVc1 = await service.resolveWebAddInstance(mainGuild, 'vc-1');
        expect(addVc1?.instanceId).toBe('main');
        expect(addVc1?.allocationId).not.toBe('');

        const addVc2 = await service.resolveWebAddInstance(mainGuild, 'vc-2');
        expect(addVc2?.instanceId).toBe('instance-2');
        expect(addVc2?.allocationId).not.toBe('');

        service.releaseWebAllocation('main', 'g-sec', addVc1!.allocationId);
        service.releaseWebAllocation('instance-2', 'g-sec', addVc2!.allocationId);

        // SmartQueue sync catches rejections safely without unhandledRejection and processes subsequent updates in order
        let smartQueueDelivered = 0;
        (worker2 as any).socket.on('settings:smartQueue', () => {
            smartQueueDelivered += 1;
        });
        service.broadcastSmartQueueUpdate('g-sec', true);
        await waitFor(() => rejectFirstSmartQueue !== null);
        service.broadcastSmartQueueUpdate('g-sec', false);
        await waitFor(() => smartQueueDelivered === 2);
        expect(setAlternate.mock.calls.length).toBe(1);
        rejectFirstSmartQueue!(new Error('Transient proxy disconnect'));
        await waitFor(() => setAlternate.mock.calls.length === 2);
        expect(appliedOrders).toEqual([false]);
    });

    it('enforces coordinator-verified membership, malformed payload guards, same-channel Web Add co-ownership, local commit confirmation, generation resets, and Stay reconciliation', async () => {
        const prevWebEnabled = testSettings.features.web.enabled;
        const prevStayEnabled = testSettings.features.stay.enabled;
        testSettings.features.web.enabled = true;
        testSettings.features.stay.enabled = true;
        try {
            const fullPerms = [
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.Connect,
                PermissionsBitField.Flags.Speak,
                PermissionsBitField.Flags.SendMessages,
            ];
            const vc1 = makeVoiceChannel('vc-1', {
                'bot-main': fullPerms,
                'bot-2': fullPerms,
            });
            const vc2 = makeVoiceChannel('vc-2', {
                'bot-main': fullPerms,
                'bot-2': fullPerms,
            });
            const mainGuild: any = {
                id: 'g-ver',
                name: 'Verified Guild',
                channels: {
                    cache: new Map([
                        ['vc-1', vc1],
                        ['vc-2', vc2],
                    ]),
                },
                members: {
                    cache: new Map<string, any>([
                        [
                            'bot-main',
                            { id: 'bot-main', voice: { channelId: null } },
                        ],
                        ['bot-2', { id: 'bot-2', voice: { channelId: null } }],
                    ]),
                    me: { id: 'bot-main', voice: { channelId: null } },
                },
            };
            const unverifiedGuild: any = {
                id: 'g-unverified',
                name: 'Unverified Guild',
                channels: {
                    cache: new Map([['vc-1', vc1]]),
                },
                members: {
                    cache: new Map<string, any>([
                        [
                            'bot-main',
                            { id: 'bot-main', voice: { channelId: null } },
                        ],
                    ]),
                    fetch: vi.fn(async () => null),
                    me: { id: 'bot-main', voice: { channelId: null } },
                },
            };
            const mainClient = createMockClient({
                botId: 'bot-main',
                botTag: 'QuaverMain#0001',
                guilds: new Map([
                    ['g-ver', mainGuild],
                    ['g-unverified', unverifiedGuild],
                ]),
            });
            mainGuild.client = mainClient;
            unverifiedGuild.client = mainClient;
            const service = new MultiInstanceService(ioServer, mainClient, {
                id: 'main',
                secret: SECRET,
                namespace: '/multi-instance',
            });
            services.push(service);

            const secPlayer: any = {
                voice: { channelId: null },
                memory: { alternate: false },
                setAlternate: vi.fn(async (enabled: boolean) => {
                    secPlayer.memory.alternate = enabled;
                }),
                reconcileStayTimeout: vi.fn(),
            };
            const secGuild: any = {
                id: 'g-ver',
                name: 'Verified Guild',
                channels: { cache: mainGuild.channels.cache },
                members: {
                    cache: new Map(),
                    me: { id: 'bot-2', voice: { channelId: null } },
                },
            };
            const secClient = createMockClient({
                botId: 'bot-2',
                botTag: 'Quaver2#0002',
                guilds: new Map([['g-ver', secGuild]]),
                players: new Map([['g-ver', secPlayer]]),
            });
            secGuild.client = secClient;
            const worker = new MultiInstanceWorker(secClient, {
                id: 'instance-2',
                secret: SECRET,
                mainUrl: baseUrl,
                namespace: '/multi-instance',
            });
            workers.push(worker);
            worker.connect();
            await waitFor(() => worker.isReady);

            const workerSocket = (worker as any).socket;

            // 1. Coordinator-verified guild membership (data:request and web:playbackEvent)
            workerSocket.emit('instance:guildUpdate', {
                guildId: 'g-unverified',
                joined: true,
            });
            await waitFor(
                () =>
                    (service as any).instances
                        .get('instance-2')
                        ?.guildIds.has('g-unverified') === true,
            );
            const spoofedData = await worker.sendDataProxyRequest({
                op: 'get',
                key: 'g-unverified',
                item: 'settings.locale',
            });
            expect(spoofedData.ok).toBe(false);
            expect(spoofedData.error).toMatch(/verified access/i);

            const emitted: Array<{ room: string; event: string }> = [];
            const origTo = ioServer.to.bind(ioServer);
            const toSpy = vi.spyOn(ioServer, 'to').mockImplementation(((
                room: any,
            ) => {
                const op = origTo(room);
                const origEmit = op.emit.bind(op);
                op.emit = ((event: string, ...args: any[]) => {
                    emitted.push({ room: String(room), event });
                    return origEmit(event, ...args);
                }) as any;
                return op;
            }) as any);
            try {
                workerSocket.emit('web:playbackEvent', {
                    guildId: 'g-unverified',
                    event: 'queueUpdate',
                    args: [[]],
                });
                workerSocket.emit('web:playbackEvent', {
                    guildId: 'g-ver',
                    event: 'arbitraryEvent',
                    args: [],
                });
                workerSocket.emit('web:playbackEvent', {
                    guildId: 'g-ver',
                    event: 'queueUpdate',
                    args: [[]],
                });
                await waitFor(() =>
                    emitted.some(
                        (e) =>
                            e.event === 'queueUpdate' &&
                            e.room === 'guild:g-ver:instance-2',
                    ),
                );
                expect(
                    emitted.some((e) => e.room.includes('g-unverified')),
                ).toBe(false);
                expect(
                    emitted.some((e) => e.event === 'arbitraryEvent'),
                ).toBe(false);
            } finally {
                toSpy.mockRestore();
            }

            // 2. Malformed socket payloads return safe denials without throwing
            const badAllocRes = await new Promise<any>((resolve) =>
                workerSocket.emit(
                    'interaction:checkAllocation',
                    null,
                    (res: any) => resolve(res),
                ),
            );
            expect(badAllocRes).toEqual({ allowed: false });

            const badWebAllocRes = await new Promise<any>((resolve) =>
                workerSocket.emit(
                    'web:checkAllocation',
                    { guildId: 123 },
                    (res: any) => resolve(res),
                ),
            );
            expect(badWebAllocRes).toEqual({ held: false });

            const badActionRes = await new Promise<any>((resolve) =>
                workerSocket.emit(
                    'interaction:action',
                    { interactionId: null, action: 42 },
                    (res: any) => resolve(res),
                ),
            );
            expect(badActionRes.ok).toBe(false);

            // 3. Same-channel reportVoiceState preserves co-owned Web Add holders; channel change releases them
            const first = await service.resolveWebAddInstance(
                mainGuild,
                'vc-1',
                'instance-2',
            );
            const second = await service.resolveWebAddInstance(
                mainGuild,
                'vc-1',
                'instance-2',
            );
            expect(first?.instanceId).toBe('instance-2');
            expect(first?.allocationId).not.toBe('');
            expect(second?.instanceId).toBe('instance-2');
            expect(second?.allocationId).not.toBe('');

            worker.reportVoiceState('g-ver', 'vc-1');
            await waitFor(
                () =>
                    (service as any).instances
                        .get('instance-2')
                        ?.voiceChannels.get('g-ver') === 'vc-1',
            );
            expect(
                await worker.confirmWebAllocation(
                    'g-ver',
                    second!.allocationId,
                    { commit: false },
                ),
            ).toBe(true);

            worker.reportVoiceState('g-ver', 'vc-2');
            await waitFor(
                () =>
                    (service as any).instances
                        .get('instance-2')
                        ?.voiceChannels.get('g-ver') === 'vc-2',
            );
            expect(
                await worker.confirmWebAllocation(
                    'g-ver',
                    second!.allocationId,
                    { commit: false },
                ),
            ).toBe(false);

            worker.reportVoiceState('g-ver', null);
            await waitFor(
                () =>
                    !(service as any).instances
                        .get('instance-2')
                        ?.voiceChannels.has('g-ver'),
            );

            // 4. confirmLocalWebAllocation confirms/commits active main allocations and rejects unknown/released ones
            const mainAlloc = await service.resolveWebAddInstance(
                mainGuild,
                'vc-1',
                'main',
            );
            expect(mainAlloc?.instanceId).toBe('main');
            expect(mainAlloc?.allocationId).not.toBe('');
            expect(
                service.confirmLocalWebAllocation(
                    'g-ver',
                    mainAlloc!.allocationId,
                    false,
                ),
            ).toBe(true);
            expect(
                service.confirmLocalWebAllocation(
                    'g-ver',
                    mainAlloc!.allocationId,
                    true,
                ),
            ).toBe(true);
            expect(
                service.confirmLocalWebAllocation(
                    'g-ver',
                    'unknown-alloc',
                    true,
                ),
            ).toBe(false);
            service.releaseWebAllocation(
                'main',
                'g-ver',
                mainAlloc!.allocationId,
            );
            expect(
                service.confirmLocalWebAllocation(
                    'g-ver',
                    mainAlloc!.allocationId,
                    true,
                ),
            ).toBe(false);

            // 5. SmartQueue coordinator generation reset + Stay reconciliation on reconnect
            service.broadcastSmartQueueUpdate('g-ver', true);
            service.broadcastSmartQueueUpdate('g-ver', false);
            await waitFor(() => secPlayer.setAlternate.mock.calls.length === 2);
            expect(secPlayer.memory.alternate).toBe(false);

            worker.disconnect();
            service.destroy();
            ioServer.of('/multi-instance').removeAllListeners('connection');
            secPlayer.voice.channelId = 'vc-1';
            secPlayer.reconcileStayTimeout.mockClear();
            await data.guild.set('g-ver', 'settings.stay.enabled', false);

            const service2 = new MultiInstanceService(ioServer, mainClient, {
                id: 'main',
                secret: SECRET,
                namespace: '/multi-instance',
            });
            services.push(service2);
            worker.connect();
            await waitFor(
                () =>
                    worker.isReady &&
                    secPlayer.reconcileStayTimeout.mock.calls.length >= 1,
            );
            expect(secPlayer.reconcileStayTimeout).toHaveBeenCalledWith(
                expect.anything(),
                false,
                null,
            );

            service2.broadcastSmartQueueUpdate('g-ver', true);
            await waitFor(() => secPlayer.setAlternate.mock.calls.length === 3);
            expect(secPlayer.memory.alternate).toBe(true);
        } finally {
            testSettings.features.web.enabled = prevWebEnabled;
            testSettings.features.stay.enabled = prevStayEnabled;
        }
    });
});
