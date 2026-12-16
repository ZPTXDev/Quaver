import type { QuaverClient } from '#src/lib';
import {
    QuaverGuild,
    type WhitelistedFeatures,
    WhitelistStatus,
} from '#src/lib/guild';
import {
    getLocalGuildPlaybackSummary,
    type WebGuildInstanceSummary,
} from '#src/lib/multiInstance';
import { type JSONResponse, settings, version } from '#src/lib/util';
import { getJSONResponse } from '@zptxdev/zptx-lib';
import CryptoJS from 'crypto-js';
import type { APIGuild, Snowflake } from 'discord.js';
import type { Socket } from 'socket.io';
import { request } from 'undici';

type WebGuild = APIGuild & {
    botInGuild?: boolean;
    idle?: boolean;
    track?: string;
    premium?: boolean;
    instances?: WebGuildInstanceSummary[];
};

async function populateGuildStates(
    client: QuaverClient,
    guilds: WebGuild[],
): Promise<WebGuild[]> {
    const inGuildIds: Snowflake[] = [];
    for (const guild of guilds) {
        guild.botInGuild = client.guilds.cache.has(guild.id);
        if (guild.botInGuild) {
            inGuildIds.push(guild.id);
        } else {
            guild.idle = true;
            guild.track = '';
            guild.instances = undefined;
        }
    }

    if (client.multiInstanceService && inGuildIds.length > 0) {
        const summaries =
            await client.multiInstanceService.getMultiGuildSummaries(inGuildIds);
        for (const guild of guilds) {
            if (!guild.botInGuild) continue;
            const instances = summaries.get(guild.id) ?? [];
            const active = instances.find(
                (inst): boolean => !inst.idle && !inst.unavailable,
            );
            const hasUnavailable = instances.some((inst): boolean =>
                Boolean(inst.unavailable),
            );
            if (active) {
                guild.idle = false;
                guild.track = active.track;
            } else if (hasUnavailable) {
                guild.idle =
                    guild.idle ??
                    !instances.some((inst): boolean => inst.channelId !== null);
            } else {
                guild.idle = true;
                guild.track = '';
            }
            guild.instances = instances;
        }
        return guilds;
    }

    for (const guild of guilds) {
        if (!guild.botInGuild) continue;
        const summary = getLocalGuildPlaybackSummary(client, guild.id);
        guild.idle = summary.idle;
        guild.track = summary.track;
    }
    return guilds;
}

export default {
    name: 'fetchguilds',
    once: false,
    async execute(
        socket: Socket & { guilds: WebGuild[] },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callback: (cb: Record<string, any>) => void,
        token?: string,
    ): Promise<void> {
        const { client } = await import('#src/main');
        if (socket.guilds) {
            const guilds = await populateGuildStates(client, socket.guilds);
            return callback({
                status: 'success',
                guilds,
                version: version.version,
            });
        }
        if (!token) return;
        const decryptedToken = CryptoJS.AES.decrypt(
            token,
            settings.features.web.encryptionKey,
        ).toString(CryptoJS.enc.Utf8);
        const guilds = await request(
            'https://discord.com/api/users/@me/guilds',
            {
                headers: {
                    Authorization: decryptedToken,
                },
            },
        );
        const response = (await getJSONResponse(guilds.body)) as JSONResponse<
            WebGuild[]
        >;
        if (response.message) return callback({ status: 'error-auth' });
        const webGuilds = await populateGuildStates(client, response);
        if (settings.premiumEnabled) {
            for (const webGuild of webGuilds) {
                if (!webGuild.botInGuild) continue;
                const cachedGuild = client.guilds.cache.get(webGuild.id);
                if (!cachedGuild) {
                    webGuild.botInGuild = false;
                    webGuild.idle = true;
                    webGuild.track = '';
                    webGuild.instances = undefined;
                    continue;
                }
                const guild = await QuaverGuild.wrap(cachedGuild);
                for (const feature of [
                    'autolyrics',
                    'autoplay',
                    'smartqueue',
                    'stay',
                ].filter(
                    (feat: WhitelistedFeatures): boolean =>
                        settings.features[feat].enabled &&
                        settings.features[feat].whitelist &&
                        settings.features[feat].premium,
                )) {
                    const whitelisted = await guild.features.checkWhitelisted(
                        feature as WhitelistedFeatures,
                    );
                    if (
                        ![
                            WhitelistStatus.NotWhitelisted,
                            WhitelistStatus.Expired,
                        ].includes(whitelisted)
                    ) {
                        webGuild.premium = true;
                        break;
                    }
                }
            }
        }
        socket.guilds = webGuilds;
        return callback({
            status: 'success',
            guilds: webGuilds,
            version: version.version,
        });
    },
};
