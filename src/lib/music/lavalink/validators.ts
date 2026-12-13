import type {
    LavalinkEventMessage,
    LavalinkPlayerData,
    LavalinkWSMessage,
    PlayerState,
    PlayerUpdateMessage,
    ReadyMessage,
    StatsMessage,
    Track,
    VoiceState,
} from './types';

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidPlayerState(value: unknown): value is PlayerState {
    if (!isRecord(value)) {
        return false;
    }
    return (
        typeof value.time === 'number' &&
        typeof value.position === 'number' &&
        typeof value.connected === 'boolean' &&
        typeof value.ping === 'number'
    );
}

export function isValidVoiceState(value: unknown): value is VoiceState {
    if (!isRecord(value)) {
        return false;
    }
    const validChannel =
        value.channelId === null ||
        value.channelId === undefined ||
        typeof value.channelId === 'string';
    return (
        typeof value.token === 'string' &&
        typeof value.endpoint === 'string' &&
        typeof value.sessionId === 'string' &&
        validChannel
    );
}

export function isValidTrack(value: unknown): value is Track {
    if (!isRecord(value)) {
        return false;
    }
    return typeof value.encoded === 'string' && isRecord(value.info);
}

export function isValidLavalinkPlayerData(
    value: unknown,
): value is LavalinkPlayerData {
    if (!isRecord(value)) {
        return false;
    }
    const validTrack = value.track === null || isValidTrack(value.track);
    const validFilters =
        value.filters === undefined || isRecord(value.filters);
    return (
        typeof value.guildId === 'string' &&
        typeof value.volume === 'number' &&
        typeof value.paused === 'boolean' &&
        isValidPlayerState(value.state) &&
        isValidVoiceState(value.voice) &&
        validTrack &&
        validFilters
    );
}

export function isValidLavalinkPlayerDataArray(
    value: unknown,
): value is LavalinkPlayerData[] {
    return Array.isArray(value) && value.every(isValidLavalinkPlayerData);
}

function isValidReadyMessage(
    record: Record<string, unknown>,
): record is ReadyMessage & Record<string, unknown> {
    return (
        typeof record.sessionId === 'string' &&
        typeof record.resumed === 'boolean'
    );
}

function isValidStatsMessage(
    record: Record<string, unknown>,
): record is StatsMessage & Record<string, unknown> {
    return (
        typeof record.players === 'number' &&
        typeof record.playingPlayers === 'number' &&
        typeof record.uptime === 'number' &&
        isRecord(record.memory) &&
        isRecord(record.cpu)
    );
}

function isValidPlayerUpdateMessage(
    record: Record<string, unknown>,
): record is PlayerUpdateMessage & Record<string, unknown> {
    return (
        typeof record.guildId === 'string' && isValidPlayerState(record.state)
    );
}

function isValidTrackException(value: unknown): boolean {
    if (!isRecord(value)) {
        return false;
    }
    const validMessage =
        value.message === null ||
        value.message === undefined ||
        typeof value.message === 'string';
    return (
        validMessage &&
        typeof value.severity === 'string' &&
        typeof value.cause === 'string'
    );
}

function isValidEventMessage(
    record: Record<string, unknown>,
): record is LavalinkEventMessage & Record<string, unknown> {
    if (typeof record.guildId !== 'string' || typeof record.type !== 'string') {
        return false;
    }
    switch (record.type) {
        case 'TrackStartEvent':
            return isValidTrack(record.track);
        case 'TrackEndEvent':
            return (
                isValidTrack(record.track) && typeof record.reason === 'string'
            );
        case 'TrackExceptionEvent':
            return (
                isValidTrack(record.track) &&
                isValidTrackException(record.exception)
            );
        case 'TrackStuckEvent':
            return (
                isValidTrack(record.track) &&
                typeof record.thresholdMs === 'number'
            );
        case 'WebSocketClosedEvent':
            return (
                typeof record.code === 'number' &&
                typeof record.reason === 'string' &&
                typeof record.byRemote === 'boolean'
            );
        default:
            return false;
    }
}

export function isValidNativeWSMessage(
    record: Record<string, unknown>,
): record is LavalinkWSMessage & Record<string, unknown> {
    switch (record.op) {
        case 'ready':
            return isValidReadyMessage(record);
        case 'stats':
            return isValidStatsMessage(record);
        case 'playerUpdate':
            return isValidPlayerUpdateMessage(record);
        case 'event':
            return isValidEventMessage(record);
        default:
            return false;
    }
}
