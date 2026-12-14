import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { data } from '#src/lib/data';
import { setLocales } from '#src/lib/locales';
import { Collection, GatewayDispatchEvents } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggerMock, testSettings } from '../../../vitest.setup';
import { QuaverClient } from '../QuaverClient';
import { MessageOptionsBuilderType } from '../ReplyHandler';
import { QuaverCluster, QuaverNode } from '../music';

describe('QuaverClient', () => {
    const clients: QuaverClient[] = [];
    const tempDirs: string[] = [];

    beforeEach(() => {
        const col = new Collection<string, unknown>();
        col.set('en', {
            MUSIC: {
                PLAYER: { CONNECTION_UNSTABLE: 'Unstable voice connection' },
            },
        });
        setLocales(col);
        data.guild = { get: vi.fn(async () => 'en') } as any;
    });

    afterEach(async () => {
        while (clients.length > 0) {
            const c = clients.pop()!;
            c.music?.disconnect();
            const affinity = (
                c.music as unknown as {
                    regionAffinity?: { keyv?: { disconnect?: () => Promise<void> } };
                }
            )?.regionAffinity;
            await affinity?.keyv?.disconnect?.();
            await c.destroy();
        }
        while (tempDirs.length > 0) {
            const d = tempDirs.pop()!;
            rmSync(d, { recursive: true, force: true });
        }
        data.guild = null as any;
    });

    function createClient(io?: any): QuaverClient {
        const client = new QuaverClient(io, { intents: [] });
        clients.push(client);
        return client;
    }

    it('configures single-node QuaverNode and wires voice event forwarding and error handling', async () => {
        const client = createClient();
        client.connectToMusicNode();
        expect(client.music).toBeInstanceOf(QuaverNode);

        const handleVoiceSpy = vi
            .spyOn(client.music!.players, 'handleVoiceUpdate')
            .mockResolvedValue(true);
        const getNodeSpy = vi
            .spyOn(client.music!.players, 'getNodeIdForGuild')
            .mockReturnValue('localhost:2333');
        const updateEndpointSpy = vi
            .spyOn(client.connectionHealth, 'updateMediaEndpoint')
            .mockImplementation(() => undefined);

        const serverListeners = client.ws.listeners(
            GatewayDispatchEvents.VoiceServerUpdate,
        );
        const stateListeners = client.ws.listeners(
            GatewayDispatchEvents.VoiceStateUpdate,
        );
        expect(serverListeners).toHaveLength(1);
        expect(stateListeners).toHaveLength(1);

        await serverListeners[0]({
            guild_id: 'g-1',
            endpoint: 'c-sin1.discord.media',
            token: 't',
        });
        expect(getNodeSpy).toHaveBeenCalledWith('g-1');
        expect(updateEndpointSpy).toHaveBeenCalledWith(
            'c-sin1.discord.media',
            'localhost:2333',
        );
        expect(handleVoiceSpy).toHaveBeenCalled();

        await stateListeners[0]({ guild_id: 'g-1', session_id: 's' });
        expect(handleVoiceSpy).toHaveBeenCalledTimes(2);

        client.updateHandler = { restartInProgress: true } as any;
        expect(
            await serverListeners[0]({ guild_id: 'g-1', endpoint: 'e' }),
        ).toBe(false);
        expect(await stateListeners[0]({ guild_id: 'g-1' })).toBe(false);

        client.updateHandler = { restartInProgress: false } as any;
        handleVoiceSpy.mockRejectedValueOnce(new Error('voice fail'));
        expect(
            await serverListeners[0]({ guild_id: 'g-1', endpoint: null }),
        ).toBe(false);
        handleVoiceSpy.mockRejectedValueOnce('raw state fail');
        expect(await stateListeners[0]({ guild_id: 'g-1' })).toBe(false);
        expect(loggerMock.warn).toHaveBeenCalledTimes(2);
    });

    it('configures multi-node QuaverCluster and forwards gateway/media health events safely', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'quaver-qc-'));
        tempDirs.push(dir);
        testSettings.database.path = join(dir, 'affinity.sqlite');
        testSettings.regionAffinity.enabled = false;
        testSettings.features.web.enabled = true;
        testSettings.lavalink = {
            nodes: [
                {
                    host: '127.0.0.1',
                    port: 2333,
                    password: 'pass',
                    secure: false,
                    region: 'singapore',
                },
                {
                    host: '127.0.0.1',
                    port: 2334,
                    password: 'pass',
                    secure: false,
                    region: 'us-east',
                },
            ],
        };

        const roomEmit = vi.fn();
        const io: any = {
            engine: { clientsCount: 1 },
            sockets: {
                adapter: {
                    rooms: new Map([['g-1', new Set(['sock-1'])]]),
                },
            },
            to: vi.fn(() => ({ emit: roomEmit })),
        };

        const client = createClient(io);
        client.connectToMusicNode();
        expect(client.music).toBeInstanceOf(QuaverCluster);
        expect((client.music as QuaverCluster).nodes.size).toBe(2);

        const sendMessage = vi.fn(async () => undefined);
        vi.spyOn(client.music!.players, 'fetch').mockResolvedValue({
            voice: { connected: true },
            queue: { channel: { id: 'tc-1' } },
            sendMessage,
        } as any);
        client.guilds.cache.set('g-1', { id: 'g-1', client } as any);

        client.emit('gatewayHealthUpdate' as any, { averagePing: 25 });
        await new Promise((r) => setTimeout(r, 20));
        expect(roomEmit).toHaveBeenCalledWith('gatewayHealthUpdate', {
            averagePing: 25,
        });

        client.emit('mediaHealthUpdate' as any, {
            unstable: true,
            endpoint: 'c-sin1.discord.media',
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(roomEmit).toHaveBeenCalledWith('mediaHealthUpdate', {
            unstable: true,
            endpoint: 'c-sin1.discord.media',
        });
        expect(sendMessage).toHaveBeenCalledWith('Unstable voice connection', {
            type: MessageOptionsBuilderType.Warning,
        });

        client.emit('mediaHealthUpdate' as any, {
            unstable: false,
            endpoint: 'c-sin1.discord.media',
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(roomEmit).toHaveBeenCalledWith('mediaHealthUpdate', {
            unstable: false,
            endpoint: 'c-sin1.discord.media',
        });
    });

    it('loads events and interaction handlers cleanly from filesystem', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'quaver-evts-'));
        tempDirs.push(dir);
        const eventsDir = join(dir, 'events');
        mkdirSync(eventsDir);
        writeFileSync(
            join(eventsDir, 'customOnce.mjs'),
            'export default { once: true, execute: (fn) => fn("once") };',
        );
        writeFileSync(
            join(eventsDir, 'customOn.mjs'),
            'export default { once: false, execute: (fn) => fn("on") };',
        );

        const client = createClient();
        const loadHandlersSpy = vi
            .spyOn(client.interactionHandler, 'loadHandlers')
            .mockResolvedValueOnce(undefined);
        await client.loadHandlers(import.meta.url, ['buttons'], 'buttons');
        expect(loadHandlersSpy).toHaveBeenCalledWith(
            import.meta.url,
            ['buttons'],
            'buttons',
        );

        await client.loadEvents(
            pathToFileURL(join(dir, 'entry.mjs')).href,
            ['events'],
        );

        const spy = vi.fn();
        client.emit('customOnce' as any, spy);
        client.emit('customOnce' as any, spy);
        client.emit('customOn' as any, spy);
        client.emit('customOn' as any, spy);

        expect(spy).toHaveBeenCalledTimes(3);
        expect(client.listenerCount('interactionCreate')).toBe(1);
    });
});
