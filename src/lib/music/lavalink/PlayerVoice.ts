import type { LavalinkPlayer } from './LavalinkPlayer';
import { isSessionNotFoundError, type PlayerAPI } from './LavalinkRest';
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
    private submittedVoiceKey: string | null = null;
    private submittedApi: PlayerAPI | null = null;
    private submissionSeq = 0;
    private voiceQueue: Promise<unknown> = Promise.resolve();

    constructor(player: LavalinkPlayer) {
        super();
        this.player = player;
    }

    connect(
        channel: Identifiable | null,
        options: VoiceConnectOptions = {},
    ): this {
        this.voiceUpdate = {};
        this.submittedVoiceKey = null;
        this.submittedApi = null;
        this.submissionSeq++;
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
            this.applyVoiceChannelUpdate(update.channel_id);
            const previousSessionId = this.voiceUpdate.sessionId;
            this.voiceUpdate.sessionId = update.session_id;

            const voiceKey = this.buildVoiceKey();
            if (voiceKey) {
                if (
                    this.submittedVoiceKey === voiceKey &&
                    this.submittedApi === this.player.api
                ) {
                    return false;
                }
            } else if (previousSessionId === update.session_id) {
                return false;
            }
        }

        const voiceKey = this.buildVoiceKey();
        if (
            voiceKey &&
            this.channelId &&
            this.voiceUpdate.event?.endpoint &&
            this.voiceUpdate.sessionId
        ) {
            const seq = ++this.submissionSeq;
            const api = this.player.api;
            const voicePayload: VoiceState = {
                token: this.voiceUpdate.event.token,
                endpoint: this.voiceUpdate.event.endpoint,
                sessionId: this.voiceUpdate.sessionId,
                channelId: this.channelId,
            };
            return this.enqueueVoiceSubmission(
                api,
                seq,
                voiceKey,
                voicePayload,
            );
        }

        return true;
    }

    private syncPlayerSessionApi(currentApi: PlayerAPI): PlayerAPI {
        const activeSession = this.player.node?.ws?.session;
        if (
            activeSession &&
            currentApi.session?.id &&
            currentApi.session.id !== activeSession.id
        ) {
            const refreshed = activeSession.player(this.player.id);
            this.player.api = refreshed;
            return refreshed;
        }
        return currentApi;
    }

    private enqueueVoiceSubmission(
        api: PlayerAPI,
        seq: number,
        voiceKey: string,
        voicePayload: VoiceState,
    ): Promise<boolean> {
        const task = async (): Promise<boolean> => {
            if (this.submissionSeq !== seq || this.player.api !== api) {
                return true;
            }
            let activeApi = this.syncPlayerSessionApi(api);
            this.player.node.emit('debug', {
                system: 'player',
                subsystem: 'voice',
                message: 'submitting voice update to node.',
                player: this.player,
            });
            let data;
            try {
                data = await activeApi.update({ voice: voicePayload });
            } catch (error) {
                if (!isSessionNotFoundError(error)) {
                    throw error;
                }
                const nextApi = this.syncPlayerSessionApi(activeApi);
                if (nextApi === activeApi) {
                    throw error;
                }
                activeApi = nextApi;
                data = await activeApi.update({ voice: voicePayload });
            }
            if (this.submissionSeq === seq && this.player.api === activeApi) {
                this.submittedVoiceKey = voiceKey;
                this.submittedApi = activeApi;
                this.player.patch(data);
            }
            return true;
        };
        const next = this.voiceQueue.then(task, task);
        this.voiceQueue = next.catch((): void => {
            void 0;
        });
        return next;
    }

    private applyVoiceChannelUpdate(channel: string | null): void {
        if (!channel) {
            if (this.channelId) {
                this.emit('channelLeave', this.channelId);
                this.channelId = null;
                this.voiceUpdate = {};
                this.submittedVoiceKey = null;
                this.submittedApi = null;
                this.submissionSeq++;
            }
            return;
        }
        if (!this.channelId) {
            this.channelId = channel;
            this.emit('channelJoin', channel);
        } else if (channel !== this.channelId) {
            this.emit('channelMove', this.channelId, channel);
            this.channelId = channel;
        }
    }

    private buildVoiceKey(): string | null {
        if (
            !this.channelId ||
            !this.voiceUpdate.event?.endpoint ||
            !this.voiceUpdate.sessionId
        ) {
            return null;
        }
        return `${this.channelId}\0${this.voiceUpdate.sessionId}\0${this.voiceUpdate.event.token}\0${this.voiceUpdate.event.endpoint}`;
    }
}
