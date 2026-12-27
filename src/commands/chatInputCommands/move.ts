import { MessageOptionsBuilderType } from '#src/lib';
import { ChatInputCommandHandler } from '#src/lib/builders';
import { QuaverGuild } from '#src/lib/guild';
import { getLocaleString } from '#src/lib/locales';
import { PlayerResponse } from '#src/lib/music';
import type { QuaverSong } from '#src/lib/util';
import {
    Check,
    getRequesterStatus,
    getTrackMarkdownLocaleString,
    RequesterStatus,
    settings,
} from '#src/lib/util';
import {
    type GuildMember,
    SlashCommandBuilder,
    type SlashCommandIntegerOption,
} from 'discord.js';

export default new ChatInputCommandHandler()
    .setData(
        new SlashCommandBuilder()
            .setName('move')
            .setDescription(
                getLocaleString(
                    settings.defaultLocaleCode,
                    'CMD.MOVE.DESCRIPTION',
                ),
            )
            .addIntegerOption(
                (option): SlashCommandIntegerOption =>
                    option
                        .setName('old_position')
                        .setDescription(
                            getLocaleString(
                                settings.defaultLocaleCode,
                                'CMD.MOVE.OPTION.OLD_POSITION',
                            ),
                        )
                        .setMinValue(1)
                        .setRequired(true)
                        .setAutocomplete(true),
            )
            .addIntegerOption(
                (option): SlashCommandIntegerOption =>
                    option
                        .setName('new_position')
                        .setDescription(
                            getLocaleString(
                                settings.defaultLocaleCode,
                                'CMD.MOVE.OPTION.NEW_POSITION',
                            ),
                        )
                        .setMinValue(1)
                        .setRequired(true),
            ),
    )
    .setChecks([
        Check.GuildOnly,
        Check.ActiveSession,
        Check.InVoice,
        Check.InSessionVoice,
    ])
    .setExecute(async function (interaction): Promise<void> {
        const oldPosition = interaction.options.getInteger('old_position');
        const newPosition = interaction.options.getInteger('new_position');
        const guild = await QuaverGuild.wrap(interaction.guild);
        const player = await guild.getPlayer();
        const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
        const track = player.queue.tracks[oldPosition - 1];
        if (
            track &&
            (await getRequesterStatus(
                track,
                interaction.member as GuildMember,
                player.queue.channel,
            )) === RequesterStatus.NotRequester
        ) {
            await interaction.replyHandler.reply(
                guild.locale('CHECK.NOT_REQUESTER'),
                { type: MessageOptionsBuilderType.Error },
            );
            return;
        }
        const response = await player.moveQueuedTrack(
            oldPosition,
            newPosition,
            interaction.user,
            showArtist,
            track?.id,
        );
        switch (response) {
            case PlayerResponse.QueueInsufficientTracks:
                await interaction.replyHandler.reply(
                    guild.locale('CMD.MOVE.RESPONSE.QUEUE_INSUFFICIENT_TRACKS'),
                    { type: MessageOptionsBuilderType.Error },
                );
                return;
            case PlayerResponse.InputOutOfRange:
                await interaction.replyHandler.reply(
                    guild.locale('CMD.MOVE.RESPONSE.OUT_OF_RANGE'),
                    { type: MessageOptionsBuilderType.Error },
                );
                return;
            case PlayerResponse.InputInvalid:
                await interaction.replyHandler.reply(
                    guild.locale('CMD.MOVE.RESPONSE.MOVING_IN_PLACE'),
                    { type: MessageOptionsBuilderType.Error },
                );
                return;
            case PlayerResponse.FeatureConflict:
                await interaction.replyHandler.reply(
                    guild.locale('CMD.MOVE.RESPONSE.FEATURE_CONFLICT'),
                    { type: MessageOptionsBuilderType.Error },
                );
                return;
            case PlayerResponse.Success: {
                const updatedPosition =
                    player.queue.tracks.findIndex(
                        (t: QuaverSong): boolean => t.id === track.id,
                    ) + 1;
                await interaction.replyHandler.reply(
                    guild.locale(
                        'CMD.MOVE.RESPONSE.SUCCESS',
                        getTrackMarkdownLocaleString(track, showArtist),
                        oldPosition.toString(),
                        updatedPosition.toString(),
                    ),
                    { type: MessageOptionsBuilderType.Success },
                );
            }
        }
    });
