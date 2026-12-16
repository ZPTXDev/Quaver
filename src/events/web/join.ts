import { getGuildWebRoom, getPlayerWebRoom } from '#src/lib/multiInstance';
import type { APIGuild, Snowflake } from 'discord.js';
import type { Socket } from 'socket.io';

export default {
    name: 'join',
    once: false,
    async execute(
        socket: Socket & {
            focused?: Snowflake;
            focusedInstance?: string;
            guilds: APIGuild[];
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callback: (cb: Record<string, any>) => void,
        guildId: Snowflake,
        instanceId?: string,
    ): Promise<void> {
        const { client } = await import('#src/main');
        if (!socket.guilds?.find((guild): boolean => guild.id === guildId)) {
            return callback({ status: 'error-auth' });
        }
        if (!client.guilds.cache.get(guildId)) {
            return callback({ status: 'error-generic' });
        }
        const mainId =
            client.multiInstanceService?.getMainInstanceId() ?? 'main';
        const targetInstanceId =
            instanceId &&
            (instanceId === mainId ||
                client.multiInstanceService?.hasSecondaryInstanceInGuild(
                    instanceId,
                    guildId,
                ))
                ? instanceId
                : mainId;
        if (socket.focused) {
            socket.leave(getGuildWebRoom(socket.focused));
            if (socket.focusedInstance) {
                socket.leave(
                    getPlayerWebRoom(socket.focused, socket.focusedInstance),
                );
            }
        }
        socket.focused = guildId;
        socket.focusedInstance = targetInstanceId;
        socket.join(getGuildWebRoom(guildId));
        socket.join(getPlayerWebRoom(guildId, targetInstanceId));
        return callback({ status: 'success', instanceId: targetInstanceId });
    },
};
