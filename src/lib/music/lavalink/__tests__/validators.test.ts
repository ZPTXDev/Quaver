import { describe, expect, it } from 'vitest';
import {
    isRecord,
    isValidLavalinkPlayerData,
    isValidLavalinkPlayerDataArray,
    isValidNativeWSMessage,
    isValidPlayerState,
    isValidTrack,
    isValidVoiceState,
} from '../validators';

const validState = {
    time: 1000,
    position: 250,
    connected: true,
    ping: 15,
};

const validVoice = {
    token: 'voice-token',
    endpoint: 'sin.discord.media:443',
    sessionId: 'voice-session',
    channelId: 'chan-1',
};

const validTrack = {
    encoded: 'QAAAjQIA',
    info: {
        identifier: 'track-1',
        isSeekable: true,
        author: 'Artist',
        length: 120000,
        isStream: false,
        position: 0,
        title: 'Track Title',
        uri: 'https://example.com',
        artworkUrl: null,
        isrc: null,
        sourceName: 'youtube',
    },
    pluginInfo: {},
    userData: {},
};

const validPlayerData = {
    guildId: 'guild-1',
    track: validTrack,
    volume: 100,
    paused: false,
    state: validState,
    voice: validVoice,
    filters: {},
};

describe('lavalink validators', () => {
    it('validates plain records while rejecting primitives, arrays, and null', () => {
        expect(isRecord({})).toBe(true);
        expect(isRecord({ a: 1 })).toBe(true);
        expect(isRecord(null)).toBe(false);
        expect(isRecord([])).toBe(false);
        expect(isRecord('str')).toBe(false);
        expect(isRecord(42)).toBe(false);
    });

    it('validates PlayerState, VoiceState, and Track payloads', () => {
        expect(isValidPlayerState(validState)).toBe(true);
        expect(isValidPlayerState(null)).toBe(false);
        expect(isValidPlayerState({ ...validState, ping: '15' })).toBe(false);

        expect(isValidVoiceState(validVoice)).toBe(true);
        expect(
            isValidVoiceState({
                token: 't',
                endpoint: 'e',
                sessionId: 's',
                channelId: null,
            }),
        ).toBe(true);
        expect(
            isValidVoiceState({
                token: 't',
                endpoint: 'e',
                sessionId: 's',
            }),
        ).toBe(true);
        expect(isValidVoiceState(null)).toBe(false);
        expect(isValidVoiceState({ ...validVoice, channelId: 123 })).toBe(
            false,
        );

        expect(isValidTrack(validTrack)).toBe(true);
        expect(isValidTrack(null)).toBe(false);
        expect(isValidTrack({ encoded: 1, info: {} })).toBe(false);
        expect(isValidTrack({ encoded: 'abc', info: null })).toBe(false);
    });

    it('validates LavalinkPlayerData and arrays of player payloads', () => {
        expect(isValidLavalinkPlayerData(validPlayerData)).toBe(true);
        expect(
            isValidLavalinkPlayerData({
                ...validPlayerData,
                track: null,
                filters: undefined,
            }),
        ).toBe(true);
        expect(isValidLavalinkPlayerData('bad')).toBe(false);
        expect(
            isValidLavalinkPlayerData({ ...validPlayerData, volume: '100' }),
        ).toBe(false);
        expect(
            isValidLavalinkPlayerData({ ...validPlayerData, filters: [] }),
        ).toBe(false);

        expect(isValidLavalinkPlayerDataArray([validPlayerData])).toBe(true);
        expect(isValidLavalinkPlayerDataArray([])).toBe(true);
        expect(isValidLavalinkPlayerDataArray({})).toBe(false);
        expect(isValidLavalinkPlayerDataArray([validPlayerData, {}])).toBe(
            false,
        );
    });

    it('validates native WebSocket messages across ready, stats, playerUpdate, and all event types', () => {
        expect(
            isValidNativeWSMessage({
                op: 'ready',
                resumed: false,
                sessionId: 'sess-1',
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'ready',
                resumed: 'yes',
                sessionId: 'sess-1',
            }),
        ).toBe(false);

        expect(
            isValidNativeWSMessage({
                op: 'stats',
                players: 1,
                playingPlayers: 1,
                uptime: 500,
                memory: {},
                cpu: {},
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'stats',
                players: 1,
                playingPlayers: 1,
                uptime: 500,
                memory: null,
                cpu: {},
            }),
        ).toBe(false);

        expect(
            isValidNativeWSMessage({
                op: 'playerUpdate',
                guildId: 'g-1',
                state: validState,
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'playerUpdate',
                guildId: 'g-1',
                state: {},
            }),
        ).toBe(false);

        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 'g-1',
                type: 'TrackStartEvent',
                track: validTrack,
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 'g-1',
                type: 'TrackEndEvent',
                track: validTrack,
                reason: 'finished',
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 'g-1',
                type: 'TrackExceptionEvent',
                track: validTrack,
                exception: {
                    message: null,
                    severity: 'common',
                    cause: 'IOException',
                },
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 'g-1',
                type: 'TrackExceptionEvent',
                track: validTrack,
                exception: 'bad',
            }),
        ).toBe(false);
        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 'g-1',
                type: 'TrackStuckEvent',
                track: validTrack,
                thresholdMs: 5000,
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 'g-1',
                type: 'WebSocketClosedEvent',
                code: 4014,
                reason: 'Disconnected',
                byRemote: true,
            }),
        ).toBe(true);
        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 123,
                type: 'TrackStartEvent',
            }),
        ).toBe(false);
        expect(
            isValidNativeWSMessage({
                op: 'event',
                guildId: 'g-1',
                type: 'UnknownEvent',
            }),
        ).toBe(false);
        expect(isValidNativeWSMessage({ op: 'unknownOp' })).toBe(false);
    });
});
