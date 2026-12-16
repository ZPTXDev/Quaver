import {
    ChannelType,
    type GuildBasedChannel,
    PermissionsBitField,
    type Snowflake,
} from 'discord.js';

/**
 * Checks whether a bot user has the required Discord permissions to join
 * and play audio in a voice or stage channel, matching QuaverGuild.checkPlayerCompatibility.
 */
export function canBotConnectToChannel(
    channel: GuildBasedChannel | null | undefined,
    botUserId: Snowflake,
    requireSendMessages = false,
): boolean {
    if (!channel || !channel.isVoiceBased()) return false;
    const perms = channel.permissionsFor(botUserId);
    if (!perms) return false;

    const hasBasicPerms = perms.has([
        PermissionsBitField.Flags.ViewChannel,
        ...(requireSendMessages ? [PermissionsBitField.Flags.SendMessages] : []),
        PermissionsBitField.Flags.Connect,
        PermissionsBitField.Flags.Speak,
    ]);
    if (!hasBasicPerms) return false;

    if (channel.type === ChannelType.GuildStageVoice) {
        return perms.has(PermissionsBitField.StageModerator);
    }

    return true;
}
