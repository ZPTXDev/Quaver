import { version } from '#src/lib/util';
import type { Socket } from 'socket.io';

export const WEB_DASHBOARD_CAPABILITIES = [
    'search',
    'skipto',
    'move',
    'clear',
    'disconnect',
] as const;

export default {
    name: 'version',
    once: false,
    async execute(
        _socket: Socket,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callback: (cb: Record<string, any>) => void,
    ): Promise<void> {
        if (typeof callback !== 'function') return;
        return callback({
            status: 'success',
            version: version?.version ?? '0.0.0',
            official: Boolean(version?.official),
            capabilities: [...WEB_DASHBOARD_CAPABILITIES],
        });
    },
};
