import type { QuaverClient } from '#src/lib';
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

const WEB_SETTINGS_FEATURES: WhitelistedFeatures[] = [
    'autolyrics',
    'autoplay',
    'smartqueue',
    'stay',
];

async function handleInstancesRequest(
    client: QuaverClient,
    guildId: Snowflake,
    userId?: Snowflake,
): Promise<Record<string, unknown>> {
    if (client.multiInstanceService) {
        return client.multiInstanceService.getGuildInstances(guildId, userId);
    }
    const summary = getLocalGuildPlaybackSummary(client, guildId);
    return {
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

async function handlePlayerRequest(
    client: QuaverClient,
    guildId: Snowflake,
    instanceId?: string,
): Promise<{ ok: true; response: unknown } | { ok: false }> {
    const mainId = client.multiInstanceService?.getMainInstanceId() ?? 'main';
    if (instanceId && instanceId !== mainId && client.multiInstanceService) {
        const remote = await client.multiInstanceService.requestSecondaryPlayer(
            instanceId,
            guildId,
        );
        if (!remote.ok) return { ok: false };
        return { ok: true, response: remote.player };
    }
    const player = await client.music.players.fetch(guildId);
    return {
        ok: true,
        response: serializeWebPlayerState(client, guildId, player, mainId),
    };
}

async function handleSettingsRequest(
    client: QuaverClient,
    guildId: Snowflake,
): Promise<Record<string, { enabled: boolean; whitelisted: boolean }>> {
    const guild = await QuaverGuild.wrap(client.guilds.cache.get(guildId));
    const result: Record<string, { enabled: boolean; whitelisted: boolean }> =
        {};
    const enabledFeatures = WEB_SETTINGS_FEATURES.filter(
        (feat): boolean => settings.features[feat].enabled,
    );
    for (const feature of enabledFeatures) {
        const settingKey = `settings.${feature}${feature === 'stay' ? '.enabled' : ''}`;
        const enabled = Boolean(await data.guild.get<boolean>(guildId, settingKey));
        const whitelistedStatus = await guild.features.checkWhitelisted(feature);
        const whitelisted = ![
            WhitelistStatus.NotWhitelisted,
            WhitelistStatus.Expired,
        ].includes(whitelistedStatus);
        result[feature] = { enabled, whitelisted };
    }
    return result;
}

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
        if (!socket.guilds?.some((guild): boolean => guild.id === guildId)) {
            return callback({ status: 'error-auth' });
        }
        if (!client.guilds.cache.get(guildId)) {
            return callback({ status: 'error-generic' });
        }
        let response: unknown;
        switch (item) {
            case 'instances':
                response = await handleInstancesRequest(
                    client,
                    guildId,
                    socket.user?.id,
                );
                break;
            case 'player': {
                const playerRes = await handlePlayerRequest(
                    client,
                    guildId,
                    instanceId,
                );
                if (!playerRes.ok) return callback({ status: 'error-generic' });
                response = playerRes.response;
                break;
            }
            case 'settings':
                response = await handleSettingsRequest(client, guildId);
                break;
        }
        return callback({
            status: 'success',
            response,
            version: version.version,
            capabilities: [...WEB_DASHBOARD_CAPABILITIES],
        });
    },
};
