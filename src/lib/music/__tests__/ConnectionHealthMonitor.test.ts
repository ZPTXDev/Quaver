import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSettings } from '../../../../vitest.setup';
import { ConnectionHealthMonitor } from '../ConnectionHealthMonitor';

class MockDiscordClient extends EventEmitter {
    ws = Object.assign(new EventEmitter(), { ping: 42 });
}

describe('ConnectionHealthMonitor', () => {
    const monitors: ConnectionHealthMonitor[] = [];

    beforeEach(() => {
        vi.useFakeTimers();
        testSettings.connectionHealth = {
            gateway: {
                unstablePingThresholdMs: 200,
                unstableReconnectThreshold: 2,
                sampleIntervalSeconds: 10,
                sampleWindowSize: 3,
            },
            media: {
                checkIntervalSeconds: 30,
                unstableLatencyMs: 500,
                consecutiveFailureThreshold: 2,
                checkTimeoutMs: 1000,
            },
        };
    });

    afterEach(() => {
        while (monitors.length > 0) {
            monitors.pop()!.destroy();
        }
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    function createMonitor(regionAffinity: any = null): {
        client: MockDiscordClient;
        monitor: ConnectionHealthMonitor;
    } {
        const client = new MockDiscordClient();
        const monitor = new ConnectionHealthMonitor(
            client as any,
            regionAffinity,
        );
        monitors.push(monitor);
        return { client, monitor };
    }

    it('tracks gateway ping window, reconnect decay, and unstable state thresholds', async () => {
        const { client, monitor } = createMonitor();
        const updates: any[] = [];
        client.on('gatewayHealthUpdate', (data): void => {
            updates.push(data);
        });

        client.ws.emit('ready');
        client.emit('shardReconnecting');
        client.emit('shardResume');

        expect(monitor.getGatewayHealth()).toMatchObject({
            averagePing: 0,
            minPing: 0,
            maxPing: 0,
            unstable: false,
            reconnectCount: 0,
        });

        client.ws.ping = 50;
        await vi.advanceTimersByTimeAsync(10_000);
        client.ws.ping = 100;
        await vi.advanceTimersByTimeAsync(10_000);
        client.ws.ping = 350;
        await vi.advanceTimersByTimeAsync(10_000);
        client.ws.ping = 250;
        await vi.advanceTimersByTimeAsync(10_000);

        const health = monitor.getGatewayHealth();
        expect(health.minPing).toBe(100);
        expect(health.maxPing).toBe(350);
        expect(health.averagePing).toBe(233);
        expect(health.unstable).toBe(true);

        client.ws.ping = 20;
        for (let i = 0; i < 3; i++) {
            await vi.advanceTimersByTimeAsync(10_000);
        }
        expect(monitor.getGatewayHealth().unstable).toBe(false);

        client.emit('shardDisconnect');
        client.emit('shardDisconnect');
        expect(monitor.getGatewayHealth()).toMatchObject({
            reconnectCount: 2,
            unstable: true,
        });

        await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
        expect(monitor.getGatewayHealth().reconnectCount).toBe(0);
        expect(updates.length).toBeGreaterThan(0);
    });

    it('monitors media endpoint health, 403 success, consecutive failures, affinity updates, and endpoint clearing', async () => {
        const upsertAffinity = vi.fn(async () => undefined);
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce({ ok: false, status: 403 })
            .mockResolvedValueOnce({ ok: false, status: 500 })
            .mockRejectedValueOnce(new Error('timeout'));
        vi.stubGlobal('fetch', fetchMock);

        const { client, monitor } = createMonitor();
        monitor.setRegionAffinity({ upsertAffinity } as any);
        const mediaUpdates: any[] = [];
        client.on('mediaHealthUpdate', (data): void => {
            mediaUpdates.push(data);
        });

        monitor.updateMediaEndpoint(
            'c-sin13-f16265ef.discord.media:443',
            'node-1:2333',
        );
        await vi.waitFor((): void => {
            expect(upsertAffinity).toHaveBeenCalledTimes(1);
        });
        expect(upsertAffinity).toHaveBeenCalledWith(
            'node-1:2333',
            'c-sin',
            expect.any(Number),
        );
        expect(monitor.getMediaHealth()).toMatchObject({
            endpoint: 'c-sin13-f16265ef.discord.media:443',
            consecutiveFailures: 0,
            unstable: false,
        });

        await vi.advanceTimersByTimeAsync(30_000);
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor((): void => {
            expect(fetchMock).toHaveBeenCalledTimes(3);
        });
        expect(monitor.getMediaHealth()).toMatchObject({
            consecutiveFailures: 2,
            unstable: true,
        });

        monitor.updateMediaEndpoint(null);
        expect(monitor.getMediaHealth()).toMatchObject({
            endpoint: null,
            latencyMs: null,
            consecutiveFailures: 0,
            unstable: false,
        });
        expect(mediaUpdates.length).toBeGreaterThanOrEqual(3);
    });
});
