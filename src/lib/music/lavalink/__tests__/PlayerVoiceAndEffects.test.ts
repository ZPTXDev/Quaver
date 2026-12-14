import { describe, expect, it, vi } from 'vitest';
import { PlayerEffects } from '../PlayerEffects';
import { PlayerVoice } from '../PlayerVoice';

function createMockPlayer(): any {
    const apiUpdate = vi.fn(async (body: Record<string, unknown>) => ({
        guildId: 'guild-1',
        track: null,
        volume: 100,
        paused: false,
        state: { time: 1000, position: 0, connected: true, ping: 10 },
        voice: body.voice ?? {
            token: 'tok',
            endpoint: 'sin.discord.media:443',
            sessionId: 'vs-1',
            channelId: 'vc-1',
        },
        filters: {},
    }));
    const player: any = {
        id: 'guild-1',
        api: { update: apiUpdate },
        node: {
            userId: 'bot-1',
            emit: vi.fn(),
            options: {
                discord: {
                    sendGatewayCommand: vi.fn(),
                },
            },
        },
        patch: vi.fn(),
        setFilters: vi.fn(async () => player),
    };
    return { player, apiUpdate };
}

describe('PlayerEffects', () => {
    it('adds, toggles, merges filters, resolves conflicts, syncs, clears, and serializes effects', async () => {
        const { player } = createMockPlayer();
        const effects = new PlayerEffects(player);

        expect(effects.isEmpty).toBe(true);
        expect(effects.active).toBe(0);
        expect(await effects.clear()).toBe(false);

        const bass1 = { id: 'bass', filters: { equalizer: [{ band: 0, gain: 0.2 }] } };
        const bass2 = { id: 'bassAlt', filters: { equalizer: [{ band: 0, gain: 0.5 }] } };
        const pluginEff = { id: 'reverb', filters: { pluginFilters: { reverb: 1 } } };

        expect(await effects.set(bass1, true)).toBe(true);
        expect(await effects.set(bass1, true)).toBe(false);
        expect(effects.has('bass')).toBe(true);
        expect(effects.active).toBe(1);

        expect(await effects.toggle(pluginEff)).toBe(true);
        expect(effects.active).toBe(2);
        expect(player.setFilters).toHaveBeenLastCalledWith({
            equalizer: [{ band: 0, gain: 0.2 }],
            pluginFilters: { reverb: 1 },
        });

        expect(await effects.set(bass2, true)).toBe(true);
        expect(effects.has('bass')).toBe(false);
        expect(effects.has('bassAlt')).toBe(true);

        expect(await effects.toggle(pluginEff)).toBe(false);
        expect(effects.has('reverb')).toBe(false);

        await effects.apply();
        expect(effects.toJSON()).toEqual([bass2]);

        expect(await effects.clear()).toBe(true);
        expect(effects.isEmpty).toBe(true);

        effects.sync([bass1]);
        expect(effects.all).toEqual([bass1]);
    });
});

describe('PlayerVoice', () => {
    it('sends gateway voice commands and synchronizes Discord voice state/server updates', async () => {
        const { player, apiUpdate } = createMockPlayer();
        const voice = new PlayerVoice(player);
        const events: string[] = [];
        voice.on('channelJoin', (ch): void => {
            events.push(`join:${ch}`);
        });
        voice.on('channelMove', (from, to): void => {
            events.push(`move:${from}->${to}`);
        });
        voice.on('channelLeave', (ch): void => {
            events.push(`leave:${ch}`);
        });

        voice.connect({ id: 'vc-1' }, { deafened: true, muted: false });
        expect(
            player.node.options.discord.sendGatewayCommand,
        ).toHaveBeenCalledWith('guild-1', {
            op: 4,
            d: {
                guild_id: 'guild-1',
                channel_id: 'vc-1',
                self_deaf: true,
                self_mute: false,
            },
        });

        expect(
            await voice.handleVoiceUpdate({
                guild_id: 'guild-1',
                user_id: 'other-user',
                channel_id: 'vc-1',
                session_id: 'vs-other',
            }),
        ).toBe(false);

        expect(
            await voice.handleVoiceUpdate({
                guild_id: 'guild-1',
                token: 'tok-null',
                endpoint: null,
            }),
        ).toBe(false);

        expect(
            await voice.handleVoiceUpdate({
                guild_id: 'guild-1',
                user_id: 'bot-1',
                channel_id: 'vc-1',
                session_id: 'vs-1',
            }),
        ).toBe(true);
        expect(apiUpdate).not.toHaveBeenCalled();

        expect(
            await voice.handleVoiceUpdate({
                guild_id: 'guild-1',
                token: 'tok-1',
                endpoint: 'sin.discord.media:443',
            }),
        ).toBe(true);
        expect(apiUpdate).toHaveBeenCalledTimes(1);
        expect(player.patch).toHaveBeenCalledTimes(1);

        expect(
            await voice.handleVoiceUpdate({
                guild_id: 'guild-1',
                user_id: 'bot-1',
                channel_id: 'vc-1',
                session_id: 'vs-1',
            }),
        ).toBe(false);

        await voice.handleVoiceUpdate({
            guild_id: 'guild-1',
            user_id: 'bot-1',
            channel_id: 'vc-2',
            session_id: 'vs-1',
        });
        expect(apiUpdate).toHaveBeenCalledTimes(2);

        await voice.handleVoiceUpdate({
            guild_id: 'guild-1',
            user_id: 'bot-1',
            channel_id: null,
            session_id: 'vs-1',
        });
        expect(voice.channelId).toBeNull();
        expect(events).toEqual(['join:vc-1', 'move:vc-1->vc-2', 'leave:vc-2']);

        voice.disconnect();
        expect(
            player.node.options.discord.sendGatewayCommand,
        ).toHaveBeenLastCalledWith('guild-1', {
            op: 4,
            d: {
                guild_id: 'guild-1',
                channel_id: null,
                self_deaf: false,
                self_mute: false,
            },
        });
    });
});
