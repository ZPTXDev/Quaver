import { ForceType, MessageOptionsBuilderType } from '#src/lib';
import { ButtonHandler } from '#src/lib/builders';
import { QuaverGuild } from '#src/lib/guild';
import type { LocaleKey } from '#src/lib/locales';
import { logger } from '#src/lib/logger';
import { searchState, updateHandler } from '#src/lib/state';
import type { Song } from '#src/lib/music';
import { buildMessageOptions, Check, getTrackMarkdownLocaleString, type QuaverChannels, settings, acceptableSources, } from '#src/lib/util';
import { msToTime, msToTimeString } from '@zptxdev/zptx-lib';
import {
    ActionRowBuilder,
    type APIActionRowComponent,
    type APIButtonComponent,
    type APISelectMenuOption,
    type APIStringSelectComponent,
    ButtonBuilder,
    ContainerBuilder,
    ContainerComponent,
    type GuildMember,
    StringSelectMenuBuilder,
    TextDisplayBuilder,
} from 'discord.js';

export default new ButtonHandler()
    .setChecks([Check.InteractionStarter])
    .setExecute(async function (interaction): Promise<void> {
        const guild = await QuaverGuild.wrap(interaction.guild);
        const showArtist = (await guild.settings.get<boolean>('showartist')) ?? true;
        // Check if all available source emojis are configured
        const availableSources = Object.keys(acceptableSources);
        const allSourceEmojisConfigured = availableSources.every(
            (source): boolean => !!settings.emojis[source as keyof typeof settings.emojis]
        );
        const showSourceLabels = (await guild.settings.get<boolean>('showsourcelabels')) ?? allSourceEmojisConfigured;
        const state = searchState[interaction.message.id];
        if (!state) {
            await interaction.replyHandler.reply(
                guild.locale('DISCORD.INTERACTION.EXPIRED'),
                { components: [], force: ForceType.Update },
            );
            return;
        }
        const target = interaction.customId.split(':')[1];
        if (target === 'add') {
            const tracks = state.selected;
            const compatible = await guild.checkPlayerCompatibility({
                member: interaction.member as GuildMember,
                textChannel: interaction.channel,
                runChecks: true,
                replyHandler: interaction.replyHandler,
            });
            if (!compatible) return;
            clearTimeout(state.timeout);
            if (updateHandler.restartInProgress) {
                await interaction.replyHandler.reply(
                    guild.locale('MUSIC.PLAYER.RESTARTING.ACTION_BLOCKED'),
                    {
                        type: MessageOptionsBuilderType.Error,
                        components: [],
                        force: ForceType.Update,
                    },
                );
                return;
            }
            const resolvedTracks = searchState[interaction.message.id].pages
                .flat()
                .filter((track): boolean => tracks.includes(track.id));
            if (resolvedTracks.length === 0) {
                await interaction.replyHandler.reply(
                    guild.locale('CMD.SEARCH.RESPONSE.LOAD_FAILED'),
                    {
                        type: MessageOptionsBuilderType.Error,
                        components: [],
                        force: ForceType.Update,
                    },
                );
                return;
            }
            let msg: LocaleKey;
            let extras: string[];
            if (resolvedTracks.length === 1) {
                msg = 'MUSIC.QUEUE.TRACK_ADDED.SINGLE.DEFAULT';
                const sourceEmoji = showSourceLabels && resolvedTracks[0].info.sourceName
                    ? settings.emojis?.[resolvedTracks[0].info.sourceName as keyof typeof settings.emojis] || ''
                    : '';
                const sourcePrefix = sourceEmoji ? `${sourceEmoji} ` : '';
                extras = [`${sourcePrefix}${getTrackMarkdownLocaleString(resolvedTracks[0], showArtist)}`];
            } else {
                msg = 'MUSIC.QUEUE.TRACK_ADDED.MULTIPLE.DEFAULT';
                extras = [
                    resolvedTracks.length.toString(),
                    guild.locale('MISC.YOUR_SEARCH'),
                ];
            }
            const player = await guild.getPlayer({
                textChannel: interaction.channel as QuaverChannels,
                voiceChannelId: (interaction.member as GuildMember).voice
                    .channelId,
                replyHandler: interaction.replyHandler,
                interactionId: interaction.id,
            });
            if (!player) return;
            const position = await player.addTracksToQueue(
                resolvedTracks,
                interaction.user.id,
                false,
                showArtist,
            );
            await interaction.replyHandler.reply(
                new ContainerBuilder().addTextDisplayComponents(
                    guild.builders.textDisplayLocale(msg, ...extras),
                    ...(position !== '0'
                        ? [
                              new TextDisplayBuilder().setContent(
                                  `-# ${guild.locale(
                                      'MISC.POSITION',
                                  )}: ${position}`,
                              ),
                          ]
                        : []),
                ),
                {
                    type: MessageOptionsBuilderType.Success,
                    components: [],
                    force: ForceType.Update,
                },
            );
            guild.sendWebUpdate('queueUpdate', player.decorateQueue());
            delete searchState[interaction.message.id];
            return;
        }
        const page = parseInt(target);
        clearTimeout(state.timeout);
        state.timeout = setTimeout(
            async (g, message): Promise<void> => {
                try {
                    await message.edit(
                        buildMessageOptions(
                            g.locale('DISCORD.INTERACTION.EXPIRED'),
                            { components: [] },
                        ),
                    );
                } catch (error) {
                    if (error instanceof Error) {
                        logger.error(`${error.message}\n${error.stack}`);
                    }
                }
                delete searchState[message.id];
            },
            30_000,
            guild,
            interaction.message,
        );
        const pages = state.pages;
        const firstIndex = 10 * (page - 1) + 1;
        const pageSize = pages[page - 1].length;
        const largestIndexSize = (firstIndex + pageSize - 1).toString().length;
        if (
            !(interaction.message.components[0] instanceof ContainerComponent)
        ) {
            return;
        }
        const container = new ContainerBuilder(
            interaction.message.components[0].toJSON(),
        );
        if (!(container.components[0] instanceof TextDisplayBuilder)) {
            return;
        }
        container.components[0] = new TextDisplayBuilder().setContent(
            pages[page - 1]
                .map((track: Song, index): string => {
                    const duration = msToTime(track.info.length);
                    let durationString = track.info.isStream
                        ? '∞'
                        : msToTimeString(duration, true);
                    if (durationString === 'MORE_THAN_A_DAY') {
                        durationString = guild.locale('MISC.MORE_THAN_A_DAY');
                    }
                    const sourceEmoji = showSourceLabels && track.info.sourceName
                        ? settings.emojis?.[track.info.sourceName as keyof typeof settings.emojis] || ''
                        : '';
                    const sourcePrefix = sourceEmoji ? `${sourceEmoji} ` : '';

                    const indexStr = `\`${(firstIndex + index)
                        .toString()
                        .padStart(
                            largestIndexSize,
                            ' ',
                        )}.\` `;
                    const trackStr = `**${getTrackMarkdownLocaleString(
                        track,
                        showArtist,
                    )}**`;
                    const durationStr = ` \`[${durationString}]\``;

                    const baseLength = indexStr.length + durationStr.length;
                    const maxTrackLength = 300 - baseLength - sourcePrefix.length;

                    let finalTrackStr = trackStr;
                    if (trackStr.length > maxTrackLength) {
                        const ellipsis = '…';
                        finalTrackStr = `**${trackStr.substring(0, maxTrackLength - ellipsis.length - 4)}${ellipsis}**`;
                    }

                    return `${indexStr}${sourcePrefix}${finalTrackStr}${durationStr}`;
                })
                .join('\n'),
        );
        if (!(container.components[1] instanceof TextDisplayBuilder)) return;
        container.components[1] = new TextDisplayBuilder().setContent(
            guild.locale(
                'MISC.PAGE',
                page.toString(),
                pages.length.toString(),
            ) + ' | ' + guild.locale(
                'MISC.EXPIRES',
                Math.floor((Date.now() + 30000) / 1000).toString(),
            )
        );
        const selectMenuActionRow =
            ActionRowBuilder.from<StringSelectMenuBuilder>(
                container.components[3].toJSON() as APIActionRowComponent<APIStringSelectComponent>,
            );
        const pageOptions = pages[page - 1].map(
            (track, index: number): APISelectMenuOption => {
                let label = `${firstIndex + index}. ${track.info.title}`;
                if (label.length >= 100) {
                    label = `${label.substring(0, 99)}…`;
                }
                return {
                    label: label,
                    description: track.info.author,
                    value: track.id,
                    default: !!state.selected.find(
                        (id: string): boolean => id === track.id,
                    ),
                };
            },
        );
        // Cart items (selected from other pages) fill only remaining slots,
        // ensuring page items are always shown first when the 25-option cap is hit.
        const cartOptions = state.selected
            .map((id: string): APISelectMenuOption => {
                const refPg = pages.indexOf(
                    pages.find(
                        (pg): Song =>
                            pg.find((t): boolean => t.id === id),
                    ),
                );
                const firstIdx = 10 * refPg + 1;
                const refTrack = pages[refPg].find(
                    (t): boolean => t.id === id,
                );
                let label = `${
                    firstIdx + pages[refPg].indexOf(refTrack)
                }. ${refTrack.info.title}`;
                if (label.length >= 100) {
                    label = `${label.substring(0, 99)}…`;
                }
                return {
                    label: label,
                    description: refTrack.info.author,
                    value: id,
                    default: true,
                };
            })
            .filter(
                (options): boolean =>
                    !pages[page - 1].find(
                        (track): boolean => track.id === options.value,
                    ),
            )
            .slice(0, 25 - pageOptions.length);
        const selectMenuOptions = pageOptions
            .concat(cartOptions)
            .sort(
                (a, b): number =>
                    parseInt(a.label.split('.')[0]) -
                    parseInt(b.label.split('.')[0]),
            );
        selectMenuActionRow.components[0] = StringSelectMenuBuilder.from(
            selectMenuActionRow.components[0].toJSON(),
        )
            .setOptions(selectMenuOptions)
            .setMaxValues(selectMenuOptions.length);
        container.components[3] = selectMenuActionRow;
        const buttonActionRow = ActionRowBuilder.from<ButtonBuilder>(
            container.components[4].toJSON() as APIActionRowComponent<APIButtonComponent>,
        );
        buttonActionRow.components[0] = ButtonBuilder.from(
            buttonActionRow.components[0].toJSON(),
        )
            .setCustomId(`search:${page - 1}`)
            .setDisabled(page - 1 < 1);
        buttonActionRow.components[1] = ButtonBuilder.from(
            buttonActionRow.components[1].toJSON(),
        )
            .setCustomId(`search:${page + 1}`)
            .setDisabled(page + 1 > pages.length);
        container.components[4] = buttonActionRow;
        await interaction.replyHandler.reply(container, {
            force: ForceType.Update,
        });
    });
