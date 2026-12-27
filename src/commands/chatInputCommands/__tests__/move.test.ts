import { MessageOptionsBuilderType } from '#src/lib/ReplyHandler';
import { data } from '#src/lib/data';
import { QuaverGuild } from '#src/lib/guild';
import { PlayerResponse } from '#src/lib/music';
import { PermissionsBitField } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import moveCommand from '../move';

function makeTrack(id: string, requesterId: string): any {
    return {
        id,
        requesterId,
        info: {
            title: `Track ${id}`,
            uri: `https://example.com/${id}`,
            author: 'Artist',
        },
    };
}

function makeInteraction(memberId: string): any {
    const member = {
        id: memberId,
        guild: { id: 'guild-1' },
        roles: { cache: new Set<string>() },
        client: { user: { id: 'bot-1' } },
    };
    return {
        guild: { id: 'guild-1' },
        member,
        user: { id: memberId, tag: `${memberId}#0001` },
        options: {
            getInteger: vi.fn((name: string): number =>
                name === 'old_position' ? 1 : 2,
            ),
        },
        replyHandler: { reply: vi.fn(async () => undefined) },
    };
}

function setup(requesterId: string): {
    interaction: any;
    moveQueuedTrack: ReturnType<typeof vi.fn>;
} {
    const moveQueuedTrack = vi.fn(async () => PlayerResponse.Success);
    const player = {
        queue: {
            tracks: [makeTrack('t1', requesterId), makeTrack('t2', 'other')],
            channel: {
                client: { user: { id: 'bot-1' } },
                permissionsFor: vi.fn(() => ({
                    missing: vi.fn(() => [
                        PermissionsBitField.Flags.ManageGuild,
                    ]),
                })),
            },
        },
        moveQueuedTrack,
    };
    const guild = {
        getPlayer: vi.fn(async () => player),
        settings: { get: vi.fn(async () => true) },
        locale: vi.fn((key: string): string => key),
    };
    vi.spyOn(QuaverGuild, 'wrap').mockResolvedValue(guild as any);
    data.guild = { get: vi.fn(async () => undefined) } as any;
    return { interaction: makeInteraction('user-b'), moveQueuedTrack };
}

describe('move command', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        data.guild = null as any;
    });

    it('rejects a non-requester without DJ or admin permissions', async () => {
        const { interaction, moveQueuedTrack } = setup('user-a');

        await moveCommand.execute.call(interaction, interaction);

        expect(moveQueuedTrack).not.toHaveBeenCalled();
        expect(interaction.replyHandler.reply).toHaveBeenCalledWith(
            'CHECK.NOT_REQUESTER',
            { type: MessageOptionsBuilderType.Error },
        );
    });

    it('allows the track requester to move their own track', async () => {
        const { interaction, moveQueuedTrack } = setup('user-b');

        await moveCommand.execute.call(interaction, interaction);

        expect(moveQueuedTrack).toHaveBeenCalledWith(
            1,
            2,
            interaction.user,
            true,
            't1',
        );
    });
});
