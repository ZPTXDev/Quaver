import { data } from '#src/lib/data';
import {
    QuaverGuild,
    type WhitelistedFeatures,
    WhitelistStatus,
} from '#src/lib/guild';
import {
    getLocalGuildPlaybackSummary,
    serializeWebPlayerState,
} from '#src/lib/multiInstance';
import { settings, version } from '#src/lib/util';
import type { APIGuild, APIUser, Snowflake } from 'discord.js';
import type { Socket } from 'socket.io';
import { WEB_DASHBOARD_CAPABILITIES } from './version';

export default {
    name: 'request',
    once: false,
    async execute(
        socket: Socket & { guilds: APIGuild[]; user?: APIUser },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callback: (cb: Record<string, any>) => void,
        guildId: Snowflake,
        item: 'player' | 'settings' | 'instances',
        instanceId?: string,
    ): Promise<void> {
        const { client } = await import('#src/main');
        if (!socket.guilds) return callback({ status: 'error-auth' });
        if (!socket.guilds.find((guild): boolean => guild.id === guildId)) {
            return callback({ status: 'error-auth' });
        }
        if (!client.guilds.cache.get(guildId)) {
            return callback({ status: 'error-generic' });
        }
        let response;
        switch (item) {
            case 'instances': {
                if (client.multiInstanceService) {
                    response =
                        await client.multiInstanceService.getGuildInstances(
                            guildId,
                            socket.user?.id,
                        );
                } else {
                    const summary = getLocalGuildPlaybackSummary(
                        client,
                        guildId,
                    );
                    response = {
                        instances: [
                            {
                                instanceId: 'main',
                                botUserId: client.user?.id ?? null,
                                botTag: client.user?.tag ?? 'Quaver',
                                role: 'main',
                                ...summary,
                            },
                        ],
                        recommendedInstanceId: 'main',
                    };
                }
                break;
            }
            case 'player': {
                const mainId =
                    client.multiInstanceService?.getMainInstanceId() ?? 'main';
                if (
                    instanceId &&
                    instanceId !== mainId &&
                    client.multiInstanceService
                ) {
                    const remote =
                        await client.multiInstanceService.requestSecondaryPlayer(
                            instanceId,
                            guildId,
                        );
                    if (!remote.ok) {
                        return callback({ status: 'error-generic' });
                    }
                    response = remote.player;
                } else {
                    const player = await client.music.players.fetch(guildId);
                    response = serializeWebPlayerState(
                        client,
                        guildId,
                        player,
                        mainId,
                    );
                }
                break;
            }
            case 'settings': {
                const guild = await QuaverGuild.wrap(
                    client.guilds.cache.get(guildId),
                );
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                response = {} as any;
                for (const feature of [
                    'autolyrics',
                    'autoplay',
                    'smartqueue',
                    'stay',
                ].filter(
                    (feat: WhitelistedFeatures): boolean =>
                        settings.features[feat].enabled,
                )) {
                    response[feature] = {
                        enabled: !!(await data.guild.get<boolean>(
                            guildId,
                            `settings.${feature}${
                                feature === 'stay' ? '.enabled' : ''
                            }`,
                        )),
                        whitelisted: false,
                    };
                    const whitelisted = await guild.features.checkWhitelisted(
                        feature as WhitelistedFeatures,
                    );
                    if (
                        ![
                            WhitelistStatus.NotWhitelisted,
                            WhitelistStatus.Expired,
                        ].includes(whitelisted)
                    ) {
                        response[feature].whitelisted = true;
                    }
                }
            }
        }
        return callback({
            status: 'success',
            response,
            version: version.version,
            capabilities: [...WEB_DASHBOARD_CAPABILITIES],
        });
    },
};
