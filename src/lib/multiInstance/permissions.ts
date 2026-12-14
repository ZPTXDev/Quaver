import {
    ChannelType,
    type GuildBasedChannel,
    PermissionsBitField,
    type Snowflake,
} from 'discord.js';

/**
 * Checks whether a bot user has the required Discord permissions to join
 * and play audio in a voice or stage channel.
 */
export function canBotConnectToChannel(
    channel: GuildBasedChannel | null | undefined,
    botUserId: Snowflake,
): boolean {
    if (!channel || !channel.isVoiceBased()) return false;
    const perms = channel.permissionsFor(botUserId);
    if (!perms) return false;

    if (channel.type === ChannelType.GuildStageVoice) {
        return perms.has([
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.RequestToSpeak,
        ]) || perms.has([
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.Connect,
            PermissionsBitField.Flags.MuteMembers,
            PermissionsBitField.Flags.MoveMembers,
            PermissionsBitField.Flags.ManageChannels,
        ]);
    }

    return perms.has([
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.Connect,
        PermissionsBitField.Flags.Speak,
    ]);
}
