import type { DataHandler } from '#src/lib/data/DataHandler';
import type Keyv from 'keyv';
import type { DataProxyRequest, DataProxyResponse } from './types';

export type DataProxySender = (
    request: DataProxyRequest,
) => Promise<DataProxyResponse>;

/**
 * Drop-in DataHandler replacement for secondary instances that proxies
 * guild database reads and writes to the main instance over Socket.IO.
 */
export class RemoteDataHandler {
    private readonly sendRequest: DataProxySender;

    constructor(sendRequest: DataProxySender) {
        this.sendRequest = sendRequest;
    }

    async get<T>(key: string, item: string): Promise<T | undefined> {
        const res = await this.sendRequest({ op: 'get', key, item });
        if (!res.ok) {
            throw new Error(res.error ?? 'Remote data get failed');
        }
        return res.value as T | undefined;
    }

    async set(
        key: string,
        item: string,
        value: string | number | boolean,
    ): Promise<boolean> {
        const res = await this.sendRequest({ op: 'set', key, item, value });
        if (!res.ok) {
            throw new Error(res.error ?? 'Remote data set failed');
        }
        return Boolean(res.value);
    }

    async unset(key: string, item: string): Promise<boolean> {
        const res = await this.sendRequest({ op: 'unset', key, item });
        if (!res.ok) {
            throw new Error(res.error ?? 'Remote data unset failed');
        }
        return Boolean(res.value);
    }

    get instance(): Keyv {
        throw new Error(
            'Direct Keyv instance access is not available on secondary multi-instance workers.',
        );
    }
}

export function asDataHandler(handler: RemoteDataHandler): DataHandler {
    return handler as unknown as DataHandler;
}
