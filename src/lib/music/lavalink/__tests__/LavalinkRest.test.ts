import { describe, expect, it, vi } from 'vitest';
import {
    getLavalinkURI,
    isLavalinkAPIError,
    isLavalinkHTTPError,
    isNotFoundError,
    LavalinkAPI,
    LavalinkAPIError,
    LavalinkHttpClient,
    LavalinkHTTPError,
} from '../LavalinkRest';

const sampleTrack = {
    encoded: 'QAAAjQIA',
    info: {
        identifier: 'id-1',
        isSeekable: true,
        author: 'Artist',
        length: 120000,
        isStream: false,
        position: 0,
        title: 'Sample Song',
        uri: 'https://example.com/song',
        artworkUrl: null,
        isrc: null,
        sourceName: 'youtube',
    },
    pluginInfo: {},
    userData: {},
};

const samplePlayer = {
    guildId: 'guild-1',
    track: sampleTrack,
    volume: 80,
    paused: false,
    state: { time: 1000, position: 500, connected: true, ping: 12 },
    voice: {
        token: 'v-tok',
        endpoint: 'sin.discord.media:443',
        sessionId: 'v-sess',
        channelId: 'ch-1',
    },
    filters: {},
};

function makeJsonResponse(
    body: unknown,
    status = 200,
    statusText = 'OK',
): Response {
    return new Response(JSON.stringify(body), {
        status,
        statusText,
        headers: { 'Content-Type': 'application/json' },
    });
}

describe('LavalinkRest', () => {
    it('builds HTTP/WS URIs and instantiates typed HTTP/API errors', () => {
        expect(
            getLavalinkURI('http', { host: 'localhost', port: 2333, auth: 'a' }),
        ).toBe('http://localhost:2333');
        expect(
            getLavalinkURI('http', {
                host: 'node.local',
                port: 443,
                auth: 'a',
                tls: true,
            }),
        ).toBe('https://node.local:443');
        expect(
            getLavalinkURI('ws', {
                host: 'node.local',
                port: 443,
                auth: 'a',
                tls: true,
            }),
        ).toBe('wss://node.local:443');

        const httpErr = new LavalinkHTTPError('bad');
        expect(httpErr.name).toBe('LavalinkHTTPError');
        expect(httpErr.reason).toBe('UNKNOWN');
        expect(isLavalinkHTTPError(httpErr)).toBe(true);
        expect(isLavalinkAPIError(httpErr)).toBe(false);

        const apiErr = new LavalinkAPIError(
            {
                timestamp: 1,
                status: 404,
                error: 'Not Found',
                message: 'Missing player',
                path: '/v4/sessions/s/players/g',
            },
            undefined,
        );
        expect(apiErr.name).toBe('LavalinkAPIError');
        expect(apiErr.reason).toBe('LAVALINK');
        expect(apiErr.status).toBe(404);
        expect(isLavalinkAPIError(apiErr)).toBe(true);
        expect(isNotFoundError(apiErr)).toBe(true);
        expect(isNotFoundError(new Error('nope'))).toBe(false);
    });

    it('serializes queries, headers, bodies, stats, and handles decode, validation, abort, and HTTP errors', async () => {
        const events: string[] = [];
        const fetchMock = vi.fn<typeof globalThis.fetch>();
        const client = new LavalinkHttpClient({
            host: '127.0.0.1',
            port: 2333,
            auth: 'secret',
            userAgent: 'QuaverTest/1.0',
            timeout: 1000,
            fetch: fetchMock,
        });
        client.on('request', (ev): void => {
            events.push(ev.type);
        });

        fetchMock.mockResolvedValueOnce(
            makeJsonResponse({ ok: true }),
        );
        const jsonRes = await client.requestJson<{ ok: boolean }>({
            path: '/v4/test',
            method: 'POST',
            query: { a: '1', skip: undefined, flag: true },
            body: { hello: 'world' },
            headers: { 'X-Extra': 'yes' },
        });
        expect(jsonRes).toEqual({ ok: true });
        const [firstUrl, firstInit] = fetchMock.mock.calls[0];
        expect(firstUrl).toBe('http://127.0.0.1:2333/v4/test?a=1&flag=true');
        expect(firstInit?.headers).toMatchObject({
            Authorization: 'secret',
            'User-Agent': 'QuaverTest/1.0',
            'Content-Type': 'application/json',
            'X-Extra': 'yes',
        });

        fetchMock.mockResolvedValueOnce(
            new Response('not-json', { status: 200 }),
        );
        await expect(
            client.requestJson({ path: '/v4/bad-json' }),
        ).rejects.toMatchObject({ reason: 'DECODE' });

        fetchMock.mockResolvedValueOnce(makeJsonResponse({ wrong: 1 }));
        await expect(
            client.requestJson(
                { path: '/v4/validate' },
                (v): v is { valid: true } =>
                    typeof v === 'object' && v !== null && 'valid' in v,
            ),
        ).rejects.toMatchObject({ reason: 'VALIDATION' });

        fetchMock.mockResolvedValueOnce(
            makeJsonResponse(
                {
                    timestamp: 10,
                    status: 400,
                    error: 'Bad Request',
                    message: 'Invalid filter',
                    path: '/v4/sessions/s/players/g',
                },
                400,
            ),
        );
        await expect(
            client.execute({ path: '/v4/sessions/s/players/g' }),
        ).rejects.toBeInstanceOf(LavalinkAPIError);

        fetchMock.mockResolvedValueOnce(
            new Response('oops', { status: 502, statusText: 'Bad Gateway' }),
        );
        await expect(
            client.execute({ path: '/v4/gateway' }),
        ).rejects.toMatchObject({ reason: 'HTTP', status: 502 });

        const abortError = new Error('aborted');
        abortError.name = 'AbortError';
        fetchMock.mockRejectedValueOnce(abortError);
        await expect(
            client.execute({
                path: '/v4/slow',
                signal: new AbortController().signal,
            }),
        ).rejects.toMatchObject({ reason: 'ABORTED' });

        fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        await expect(
            client.execute({ path: '/v4/down', timeout: 0 }),
        ).rejects.toMatchObject({ reason: 'HTTP' });

        expect(client.statistics).toMatchObject({
            sent: 7,
            successful: 1,
            failed: 1,
            errored: 5,
        });
        expect(client.statistics.lastTook).toBeGreaterThanOrEqual(0);
        expect(events).toEqual([
            'success',
            'error',
            'error',
            'fail',
            'error',
            'error',
            'error',
        ]);
    });

    it('exposes LavalinkAPI, SessionAPI, and PlayerAPI endpoints including fetchOrNull and remove', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>();
        const client = new LavalinkHttpClient({
            host: 'localhost',
            port: 2333,
            auth: 'pass',
            fetch: fetchMock,
        });
        const api = new LavalinkAPI(client);

        fetchMock.mockResolvedValueOnce(
            makeJsonResponse({ version: { semver: '4.0.0' } }),
        );
        expect(await api.info()).toMatchObject({ version: { semver: '4.0.0' } });

        fetchMock.mockResolvedValueOnce(new Response('4.0.5', { status: 200 }));
        expect(await api.version()).toBe('4.0.5');

        fetchMock.mockResolvedValueOnce(makeJsonResponse({ players: 2 }));
        expect(await api.stats()).toMatchObject({ players: 2 });

        fetchMock.mockResolvedValueOnce(
            makeJsonResponse({ loadType: 'track', data: sampleTrack }),
        );
        expect(await api.loadTracks('ytsearch:hello')).toMatchObject({
            loadType: 'track',
        });

        fetchMock.mockResolvedValueOnce(makeJsonResponse(sampleTrack));
        expect(await api.decodeTrack('QAAAjQIA')).toMatchObject({
            encoded: 'QAAAjQIA',
        });

        fetchMock.mockResolvedValueOnce(makeJsonResponse([sampleTrack]));
        expect(await api.decodeTracks(['QAAAjQIA'])).toHaveLength(1);

        const session = api.session('sess/1');
        expect(session.client).toBe(client);

        fetchMock.mockResolvedValueOnce(
            makeJsonResponse({ resuming: true, timeout: 60 }),
        );
        expect(
            await session.update({ resuming: true, timeout: 60 }),
        ).toEqual({ resuming: true, timeout: 60 });

        fetchMock.mockResolvedValueOnce(makeJsonResponse([samplePlayer]));
        expect(await session.players()).toHaveLength(1);

        const playerApi = session.player('guild-1');
        expect(playerApi.client).toBe(client);

        fetchMock.mockResolvedValueOnce(makeJsonResponse(samplePlayer));
        expect(await playerApi.fetch()).toEqual(samplePlayer);

        fetchMock.mockResolvedValueOnce(
            makeJsonResponse(
                {
                    timestamp: 1,
                    status: 404,
                    error: 'Not Found',
                    message: 'Not found',
                    path: '/p',
                },
                404,
            ),
        );
        expect(await playerApi.fetchOrNull()).toBeNull();

        fetchMock.mockResolvedValueOnce(
            makeJsonResponse(
                {
                    timestamp: 1,
                    status: 500,
                    error: 'Internal',
                    message: 'Boom',
                    path: '/p',
                },
                500,
            ),
        );
        await expect(playerApi.fetchOrNull()).rejects.toBeInstanceOf(
            LavalinkAPIError,
        );

        fetchMock.mockResolvedValueOnce(makeJsonResponse(samplePlayer));
        expect(await playerApi.update({ volume: 80 }, true)).toEqual(
            samplePlayer,
        );
        expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('noReplace=true');

        fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
        expect(await playerApi.remove()).toBe(true);

        fetchMock.mockResolvedValueOnce(
            new Response('Missing', { status: 404 }),
        );
        expect(await playerApi.remove()).toBe(false);

        fetchMock.mockResolvedValueOnce(
            new Response('Failure', { status: 500 }),
        );
        await expect(playerApi.remove()).rejects.toMatchObject({
            status: 500,
        });
    });
});
