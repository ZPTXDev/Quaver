import { TypedEventEmitter } from './TypedEventEmitter';
import type {
    LavalinkConnectionInfo,
    LavalinkErrorResponse,
    LavalinkHttpClientOptions,
    LavalinkHTTPErrorReason,
    LavalinkPlayerData,
    LavalinkRequestEvent,
    LavalinkRestRequest,
    LavalinkSessionInfo,
    LavalinkStats,
    LoadResult,
    PreparedRequest,
    RESTGetAPINodeInfoResult,
    RESTPatchAPIPlayerJSONBody,
    RESTPatchAPISessionJSONBody,
    Track,
} from './types';
import {
    isValidLavalinkPlayerData,
    isValidLavalinkPlayerDataArray,
} from './validators';

const DEFAULT_TIMEOUT_MS = 15_000;

export function getLavalinkURI(
    scheme: 'http' | 'ws',
    info: LavalinkConnectionInfo,
): string {
    const protocol = info.tls ? `${scheme}s` : scheme;
    return `${protocol}://${info.host}:${info.port}`;
}

export class LavalinkHTTPError extends Error {
    readonly reason: LavalinkHTTPErrorReason;
    readonly status?: number;

    constructor(
        message: string,
        options: {
            reason?: LavalinkHTTPErrorReason;
            status?: number;
            cause?: unknown;
        } = {},
    ) {
        super(message, { cause: options.cause });
        this.reason = options.reason ?? 'UNKNOWN';
        this.status = options.status;
    }

    override get name(): string {
        return 'LavalinkHTTPError';
    }
}

export class LavalinkAPIError extends LavalinkHTTPError {
    readonly data: LavalinkErrorResponse;

    constructor(data: LavalinkErrorResponse, httpStatus?: number) {
        const status = httpStatus ?? data.status;
        super(`${data.path ?? ''} returned ${status}: ${data.message}`, {
            cause: data.trace,
            reason: 'LAVALINK',
            status,
        });
        this.data = data;
    }

    override get name(): string {
        return 'LavalinkAPIError';
    }
}

export function isLavalinkHTTPError(value: unknown): value is LavalinkHTTPError {
    return value instanceof LavalinkHTTPError;
}

export function isLavalinkAPIError(value: unknown): value is LavalinkAPIError {
    return value instanceof LavalinkAPIError;
}

export function isNotFoundError(value: unknown): boolean {
    return isLavalinkHTTPError(value) && value.status === 404;
}

export function isSessionNotFoundError(value: unknown): boolean {
    if (!isLavalinkAPIError(value) || value.status !== 404) {
        return false;
    }
    return value.data.message.toLowerCase().includes('session not found');
}

function isLavalinkErrorResponse(
    value: unknown,
): value is LavalinkErrorResponse {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const record = value as Record<string, unknown>;
    return typeof record.status === 'number' && typeof record.message === 'string';
}

type LavalinkHttpClientEvents = {
    request: (event: LavalinkRequestEvent) => void;
};

export class LavalinkHttpClient extends TypedEventEmitter<LavalinkHttpClientEvents> {
    readonly options: LavalinkHttpClientOptions;
    readonly statistics: {
        errored: number;
        failed: number;
        sent: number;
        successful: number;
        lastTook: number;
    } = {
        errored: 0,
        failed: 0,
        sent: 0,
        successful: 0,
        lastTook: -1,
    };

    constructor(options: LavalinkHttpClientOptions) {
        super();
        this.options = options;
    }

    private prepare(request: LavalinkRestRequest): PreparedRequest {
        const url = new URL(
            request.path,
            getLavalinkURI('http', this.options),
        );
        if (request.query) {
            for (const [key, value] of Object.entries(request.query)) {
                if (value !== undefined) {
                    url.searchParams.set(key, String(value));
                }
            }
        }

        const headers: Record<string, string> = {
            Authorization: this.options.auth,
            ...request.headers,
        };
        if (this.options.userAgent) {
            headers['User-Agent'] = this.options.userAgent;
        }

        let body: string | undefined;
        if (request.body !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(request.body);
        }

        const timeoutMs =
            request.timeout ?? this.options.timeout ?? DEFAULT_TIMEOUT_MS;
        let signal = request.signal;
        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
            const timeoutSignal = AbortSignal.timeout(timeoutMs);
            signal = signal
                ? AbortSignal.any([signal, timeoutSignal])
                : timeoutSignal;
        }

        return {
            url: url.toString(),
            init: {
                method: request.method ?? 'GET',
                headers,
                body,
                signal,
            },
        };
    }

    private async performFetch(
        request: LavalinkRestRequest,
    ): Promise<{ prepared: PreparedRequest; response: Response; took: number }> {
        const prepared = this.prepare(request);
        const start = performance.now();
        this.statistics.sent++;

        let response: Response;
        try {
            const fetchFn = this.options.fetch ?? globalThis.fetch;
            response = await fetchFn(prepared.url, prepared.init);
        } catch (cause) {
            const aborted =
                prepared.init.signal?.aborted ||
                (cause instanceof Error &&
                    (cause.name === 'AbortError' ||
                        cause.name === 'TimeoutError'));
            const reason: LavalinkHTTPErrorReason = aborted
                ? 'ABORTED'
                : 'HTTP';
            this.statistics.errored++;
            this.statistics.lastTook = performance.now() - start;
            this.emit('request', {
                type: 'error',
                finished: false,
                reason,
                cause,
                prepared,
            });
            throw new LavalinkHTTPError(
                aborted
                    ? 'The request was aborted.'
                    : 'Something went wrong while executing the request.',
                { cause, reason },
            );
        }

        const took = performance.now() - start;
        this.statistics.lastTook = took;

        if (response.status >= 300) {
            await this.throwForErrorResponse(prepared, response, took);
        }

        return { prepared, response, took };
    }

    private async throwForErrorResponse(
        prepared: PreparedRequest,
        response: Response,
        took: number,
    ): Promise<never> {
        let data: unknown = null;
        try {
            data = await response.json();
        } catch {
            // Non-JSON error bodies fall through to the generic HTTP error below.
        }

        if (isLavalinkErrorResponse(data)) {
            const error = new LavalinkAPIError(data, response.status);
            this.statistics.failed++;
            this.emit('request', {
                type: 'fail',
                finished: true,
                error: data,
                prepared,
                response,
                took,
            });
            throw error;
        }

        const httpError = new LavalinkHTTPError(
            `HTTP ${response.status} ${response.statusText}`,
            { reason: 'HTTP', status: response.status },
        );
        this.statistics.errored++;
        this.emit('request', {
            type: 'error',
            finished: true,
            reason: 'HTTP',
            cause: httpError,
            prepared,
            response,
            took,
        });
        throw httpError;
    }

    private recordSuccess(
        prepared: PreparedRequest,
        response: Response,
        took: number,
    ): void {
        this.statistics.successful++;
        this.emit('request', {
            type: 'success',
            finished: true,
            prepared,
            response,
            took,
        });
    }

    async execute(request: LavalinkRestRequest): Promise<Response> {
        const { prepared, response, took } = await this.performFetch(request);
        this.recordSuccess(prepared, response, took);
        return response;
    }

    async requestJson<T>(
        request: LavalinkRestRequest,
        validate?: (value: unknown) => value is T,
    ): Promise<T> {
        const { prepared, response, took } = await this.performFetch(request);

        let parsed: unknown;
        try {
            parsed = await response.json();
        } catch (cause) {
            const decodeError = new LavalinkHTTPError(
                'Unable to decode JSON response.',
                { reason: 'DECODE', status: response.status, cause },
            );
            this.statistics.errored++;
            this.emit('request', {
                type: 'error',
                finished: true,
                reason: 'DECODE',
                cause,
                prepared,
                response,
                took,
            });
            throw decodeError;
        }

        if (validate && !validate(parsed)) {
            const validationError = new LavalinkHTTPError(
                `Invalid response payload from ${request.path}.`,
                { reason: 'VALIDATION', status: response.status },
            );
            this.statistics.errored++;
            this.emit('request', {
                type: 'error',
                finished: true,
                reason: 'VALIDATION',
                cause: validationError,
                prepared,
                response,
                took,
            });
            throw validationError;
        }

        this.recordSuccess(prepared, response, took);
        return parsed as T;
    }
}

export class PlayerAPI {
    readonly session: SessionAPI;
    readonly id: string;

    constructor(session: SessionAPI, id: string) {
        this.session = session;
        this.id = id;
    }

    private get playerPath(): string {
        return `/v4/sessions/${encodeURIComponent(this.session.id)}/players/${encodeURIComponent(this.id)}`;
    }

    get client(): LavalinkHttpClient {
        return this.session.client;
    }

    fetch(): Promise<LavalinkPlayerData> {
        return this.client.requestJson<LavalinkPlayerData>(
            {
                path: this.playerPath,
                method: 'GET',
            },
            isValidLavalinkPlayerData,
        );
    }

    async fetchOrNull(): Promise<LavalinkPlayerData | null> {
        try {
            return await this.fetch();
        } catch (err) {
            if (isNotFoundError(err)) {
                return null;
            }
            throw err;
        }
    }

    update(
        body: RESTPatchAPIPlayerJSONBody,
        noReplace = false,
    ): Promise<LavalinkPlayerData> {
        return this.client.requestJson<LavalinkPlayerData>(
            {
                path: this.playerPath,
                method: 'PATCH',
                query: { noReplace },
                body,
            },
            isValidLavalinkPlayerData,
        );
    }

    async delete(): Promise<void> {
        await this.client.execute({
            path: this.playerPath,
            method: 'DELETE',
        });
    }

    async remove(): Promise<boolean> {
        try {
            await this.delete();
            return true;
        } catch (err) {
            if (isNotFoundError(err)) {
                return false;
            }
            throw err;
        }
    }
}

export class SessionAPI {
    readonly lavalink: LavalinkAPI;
    readonly id: string;

    constructor(lavalink: LavalinkAPI, id: string) {
        this.lavalink = lavalink;
        this.id = id;
    }

    private get sessionPath(): string {
        return `/v4/sessions/${encodeURIComponent(this.id)}`;
    }

    get client(): LavalinkHttpClient {
        return this.lavalink.client;
    }

    player(id: string): PlayerAPI {
        return new PlayerAPI(this, id);
    }

    update(body: RESTPatchAPISessionJSONBody): Promise<LavalinkSessionInfo> {
        return this.client.requestJson<LavalinkSessionInfo>({
            path: this.sessionPath,
            method: 'PATCH',
            body,
        });
    }

    players(): Promise<LavalinkPlayerData[]> {
        return this.client.requestJson<LavalinkPlayerData[]>(
            {
                path: `${this.sessionPath}/players`,
                method: 'GET',
            },
            isValidLavalinkPlayerDataArray,
        );
    }
}

export class LavalinkAPI {
    readonly client: LavalinkHttpClient;

    constructor(client: LavalinkHttpClient) {
        this.client = client;
    }

    session(id: string): SessionAPI {
        return new SessionAPI(this, id);
    }

    info(): Promise<RESTGetAPINodeInfoResult> {
        return this.client.requestJson<RESTGetAPINodeInfoResult>({
            path: '/v4/info',
            method: 'GET',
        });
    }

    async version(): Promise<string> {
        const response = await this.client.execute({
            path: '/version',
            method: 'GET',
        });
        return response.text();
    }

    stats(): Promise<LavalinkStats> {
        return this.client.requestJson<LavalinkStats>({
            path: '/v4/stats',
            method: 'GET',
        });
    }

    loadTracks(identifier: string): Promise<LoadResult> {
        return this.client.requestJson<LoadResult>({
            path: '/v4/loadtracks',
            method: 'GET',
            query: { identifier },
        });
    }

    decodeTrack(encodedTrack: string): Promise<Track> {
        return this.client.requestJson<Track>({
            path: '/v4/decodetrack',
            method: 'GET',
            query: { encodedTrack },
        });
    }

    decodeTracks(encodedTracks: string[]): Promise<Track[]> {
        return this.client.requestJson<Track[]>({
            path: '/v4/decodetracks',
            method: 'POST',
            body: encodedTracks,
        });
    }
}
