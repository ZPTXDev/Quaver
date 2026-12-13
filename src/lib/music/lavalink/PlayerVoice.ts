import type { LavalinkPlayer } from './LavalinkPlayer';
import { TypedEventEmitter } from './TypedEventEmitter';
import {
    getId,
    type Identifiable,
    type PlayerVoiceEvents,
    type VoiceServerUpdate,
    type VoiceState,
    type VoiceStateUpdate,
} from './types';

export interface VoiceConnectOptions {
    deafened?: boolean;
    muted?: boolean;
}

export interface StoredVoiceUpdate {
    event?: VoiceServerUpdate;
    sessionId?: string;
}

export class PlayerVoice extends TypedEventEmitter<PlayerVoiceEvents> {
    readonly player: LavalinkPlayer;
    channelId: string | null = null;
    connected = false;
    latency = -1;
    server: VoiceState | null = null;
    voiceUpdate: StoredVoiceUpdate = {};

    constructor(player: LavalinkPlayer) {
        super();
        this.player = player;
    }

    connect(
        channel: Identifiable | null,
        options: VoiceConnectOptions = {},
    ): this {
        this.voiceUpdate = {};
        const channelId = channel ? getId(channel) : null;
        this.player.node.emit('debug', {
            system: 'player',
            subsystem: 'voice',
            message: `updating voice status in guild=${this.player.id}, channel=${channelId}`,
            player: this.player,
        });
        this.player.node.options.discord.sendGatewayCommand(this.player.id, {
            op: 4,
            d: {
                guild_id: this.player.id,
                channel_id: channelId,
                self_deaf: options.deafened ?? false,
                self_mute: options.muted ?? false,
            },
        });
        return this;
    }

    disconnect(): this {
        return this.connect(null);
    }

    async handleVoiceUpdate(
        update: VoiceStateUpdate | VoiceServerUpdate,
    ): Promise<boolean> {
        if ('token' in update) {
            if (!update.endpoint) {
                return false;
            }
            this.voiceUpdate.event = update;
        } else {
            if (update.user_id !== this.player.node.userId) {
                return false;
            }
            const channel = update.channel_id;
            if (!channel) {
                if (this.channelId) {
                    this.emit('channelLeave', this.channelId);
                    this.channelId = null;
                    this.voiceUpdate = {};
                }
            } else if (!this.channelId) {
                this.channelId = channel;
                this.emit('channelJoin', channel);
            } else if (channel !== this.channelId) {
                this.emit('channelMove', this.channelId, channel);
                this.channelId = channel;
            }
            if (this.voiceUpdate.sessionId === update.session_id) {
                return false;
            }
            this.voiceUpdate.sessionId = update.session_id;
        }

        if (
            this.channelId &&
            this.voiceUpdate.event?.endpoint &&
            this.voiceUpdate.sessionId
        ) {
            this.player.node.emit('debug', {
                system: 'player',
                subsystem: 'voice',
                message: 'submitting voice update to node.',
                player: this.player,
            });
            const data = await this.player.api.update({
                voice: {
                    token: this.voiceUpdate.event.token,
                    endpoint: this.voiceUpdate.event.endpoint,
                    sessionId: this.voiceUpdate.sessionId,
                    channelId: this.channelId,
                },
            });
            this.player.patch(data);
        }

        return true;
    }
}
