import type { LavalinkNode } from './LavalinkNode';
import type { LavalinkPlayer } from './LavalinkPlayer';

export type Identifiable = string | { id: string };

export function getId(identifiable: Identifiable): string {
    return typeof identifiable === 'string' ? identifiable : identifiable.id;
}

export enum LavalinkWSClientState {
    Idle = 0,
    Handshaking = 1,
    Ready = 2,
    Connecting = 3,
    Reconnecting = 4,
    Disconnecting = 5,
}

export interface TrackInfo {
    identifier: string;
    isSeekable: boolean;
    author: string;
    length: number;
    isStream: boolean;
    position: number;
    title: string;
    uri: string | null;
    sourceName: string;
    artworkUrl: string | null;
    isrc: string | null;
}

export interface Track {
    encoded: string;
    info: TrackInfo;
    pluginInfo: Record<string, unknown>;
    userData: Record<string, unknown>;
}

export interface Song extends Track {
    requesterId?: string;
}

export interface PlaylistInfo {
    name: string;
    selectedTrack: number;
}

export interface Playlist {
    info: PlaylistInfo;
    pluginInfo: Record<string, unknown>;
    tracks: Track[];
}

export type ExceptionSeverity = 'common' | 'suspicious' | 'fault' | (string & {});

export interface TrackException {
    message: string | null;
    severity: ExceptionSeverity;
    cause: string;
}

export type LoadResult =
    | { loadType: 'track'; data: Track }
    | { loadType: 'playlist'; data: Playlist }
    | { loadType: 'search'; data: Track[] }
    | { loadType: 'empty'; data: null | Record<string, never> }
    | { loadType: 'error'; data: TrackException };

export interface EqualizerBand {
    band: number;
    gain?: number;
}

export interface KaraokeFilter {
    level?: number;
    monoLevel?: number;
    filterBand?: number;
    filterWidth?: number;
}

export interface TimescaleFilter {
    speed?: number;
    pitch?: number;
    rate?: number;
}

export interface OscillatorFilter {
    frequency?: number;
    depth?: number;
}

export type DistortionFilter = Partial<
    Record<
        | 'sinOffset'
        | 'sinScale'
        | 'cosOffset'
        | 'cosScale'
        | 'tanOffset'
        | 'tanScale'
        | 'offset'
        | 'scale',
        number
    >
>;

export interface RotationFilter {
    rotationHz?: number;
}

export type ChannelMixFilter = Partial<
    Record<
        'leftToLeft' | 'leftToRight' | 'rightToLeft' | 'rightToRight',
        number
    >
>;

export interface LowPassFilter {
    smoothing?: number;
}

export interface Filters {
    volume?: number;
    equalizer?: EqualizerBand[];
    karaoke?: KaraokeFilter;
    timescale?: TimescaleFilter;
    tremolo?: OscillatorFilter;
    vibrato?: OscillatorFilter;
    distortion?: DistortionFilter;
    rotation?: RotationFilter;
    channelMix?: ChannelMixFilter;
    lowPass?: LowPassFilter;
    pluginFilters?: Record<string, unknown>;
}

export interface PlayerEffect {
    id: string;
    filters: Filters;
}

export interface VoiceState {
    token: string;
    endpoint: string;
    sessionId: string;
    channelId: string | null;
}

export interface VoiceServerUpdate {
    token: string;
    guild_id: string;
    endpoint: string | null;
}

export interface VoiceStateUpdate {
    guild_id: string;
    channel_id: string | null;
    user_id: string;
    session_id: string;
    deaf?: boolean;
    mute?: boolean;
    self_deaf?: boolean;
    self_mute?: boolean;
    suppress?: boolean;
    request_to_speak_timestamp?: string | null;
}

export interface PlayerState {
    time: number;
    position: number;
    connected: boolean;
    ping: number;
}

export interface LavalinkPlayerData {
    guildId: string;
    track: Track | null;
    volume: number;
    paused: boolean;
    state: PlayerState;
    voice: VoiceState;
    filters: Filters;
}

export interface RESTPatchAPIPlayerTrack {
    encoded?: string | null;
    identifier?: string;
    userData?: Record<string, unknown>;
}

export interface RESTPatchAPIPlayerJSONBody {
    track?: RESTPatchAPIPlayerTrack;
    position?: number;
    endTime?: number | null;
    volume?: number;
    paused?: boolean;
    filters?: Filters;
    voice?: Partial<VoiceState> & {
        token: string;
        endpoint: string;
        sessionId: string;
    };
}

export interface RESTPatchAPISessionJSONBody {
    resuming?: boolean;
    timeout?: number;
}

export interface LavalinkSessionInfo {
    resuming: boolean;
    timeout: number;
}

export interface NodeVersionInfo {
    semver: string;
    major: number;
    minor: number;
    patch: number;
    preRelease: string | null;
    build?: string | null;
}

export interface NodeGitInfo {
    branch: string;
    commit: string;
    commitTime: number;
}

export interface NodePluginInfo {
    name: string;
    version: string;
}

export interface RESTGetAPINodeInfoResult {
    version: NodeVersionInfo;
    buildTime: number;
    git: NodeGitInfo;
    jvm: string;
    lavaplayer: string;
    sourceManagers: string[];
    filters: string[];
    plugins: NodePluginInfo[];
}

export interface LavalinkFrameStats {
    sent: number;
    nulled: number;
    deficit: number;
}

export interface LavalinkMemoryStats {
    free: number;
    used: number;
    allocated: number;
    reservable: number;
}

export interface LavalinkCPUStats {
    cores: number;
    systemLoad: number;
    lavalinkLoad: number;
}

export interface LavalinkStats {
    players: number;
    playingPlayers: number;
    uptime: number;
    memory: LavalinkMemoryStats;
    cpu: LavalinkCPUStats;
    frameStats: LavalinkFrameStats | null;
}

export type TrackEndReason =
    | 'finished'
    | 'loadFailed'
    | 'stopped'
    | 'replaced'
    | 'cleanup';

export const mayStartNext: Record<TrackEndReason, boolean> = {
    cleanup: false,
    finished: true,
    loadFailed: true,
    replaced: false,
    stopped: false,
};

export interface ReadyMessage {
    op: 'ready';
    resumed: boolean;
    sessionId: string;
}

export interface StatsMessage extends LavalinkStats {
    op: 'stats';
}

export interface PlayerUpdateMessage {
    op: 'playerUpdate';
    guildId: string;
    state: PlayerState;
}

export type LavalinkEventMessage =
    | {
          op: 'event';
          guildId: string;
          type: 'TrackStartEvent';
          track: Track;
      }
    | {
          op: 'event';
          guildId: string;
          type: 'TrackEndEvent';
          track: Track;
          reason: TrackEndReason;
      }
    | {
          op: 'event';
          guildId: string;
          type: 'TrackExceptionEvent';
          track: Track;
          exception: TrackException;
      }
    | {
          op: 'event';
          guildId: string;
          type: 'TrackStuckEvent';
          track: Track;
          thresholdMs: number;
      }
    | {
          op: 'event';
          guildId: string;
          type: 'WebSocketClosedEvent';
          code: number;
          reason: string;
          byRemote: boolean;
      };

export type LavalinkWSMessage =
    | ReadyMessage
    | StatsMessage
    | PlayerUpdateMessage
    | LavalinkEventMessage;

export interface LavalinkConnectionInfo {
    host: string;
    port: number;
    auth: string;
    tls?: boolean;
}

export interface LavalinkHttpClientOptions extends LavalinkConnectionInfo {
    timeout?: number;
    fetch?: typeof globalThis.fetch;
    userAgent?: string;
}

export interface LavalinkRestRequest {
    path: string;
    method?: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeout?: number;
}

export interface PreparedRequest {
    url: string;
    init: RequestInit;
}

export interface LavalinkErrorResponse {
    timestamp: number;
    status: number;
    error: string;
    message: string;
    path: string;
    trace?: string;
}

export type LavalinkHTTPErrorReason =
    | 'ABORTED'
    | 'DECODE'
    | 'HTTP'
    | 'LAVALINK'
    | 'VALIDATION'
    | 'UNKNOWN';

export type LavalinkRequestEvent =
    | {
          type: 'success';
          finished: true;
          prepared: PreparedRequest;
          response: Response;
          took: number;
      }
    | {
          type: 'fail';
          finished: true;
          error: LavalinkErrorResponse;
          prepared: PreparedRequest;
          response: Response;
          took: number;
      }
    | {
          type: 'error';
          finished: boolean;
          reason: LavalinkHTTPErrorReason;
          cause: unknown;
          prepared: PreparedRequest;
          response?: Response;
          took?: number;
      };

export type LavalinkWSClientReconnectFn = (
    attempt: number,
) => number | Promise<number>;

export interface LavalinkWSClientReconnectOptions {
    delay?: number | LavalinkWSClientReconnectFn;
    tries?: number;
}

export interface LavalinkWSClientOptions {
    resuming?:
        | false
        | {
              timeout?: number;
          };
    reconnecting?: false | LavalinkWSClientReconnectOptions;
    userId?: string;
    clientName?: string;
    heartbeatIntervalMs?: number;
}

export interface LavalinkWSClientConnectOptions {
    userId?: string;
    force?: boolean;
}

export interface LavalinkWSClientReadyEvent {
    took: number;
    resumed: boolean;
}

export interface LavalinkWSClientConnectedEvent {
    took: number;
    reconnected: boolean;
}

export interface LavalinkWSClientDisconnectedEvent {
    code: number;
    reason: string;
    wasClean: boolean;
    reconnecting: boolean;
}

export type LavalinkWSClientEvents = {
    ready: (event: LavalinkWSClientReadyEvent) => void;
    connected: (event: LavalinkWSClientConnectedEvent) => void;
    disconnected: (event: LavalinkWSClientDisconnectedEvent) => void;
    message: (message: LavalinkWSMessage) => void;
    pluginMessage: (op: string, message: Record<string, unknown>) => void;
    error: (error: Error) => void;
    debug: (message: string) => void;
};

export interface NodeDiscordOptions {
    userId?: string;
    sendGatewayCommand: (guildId: string, data: unknown) => void;
}

export interface NodeOptions {
    info: LavalinkConnectionInfo;
    discord: NodeDiscordOptions;
    rest?: Partial<Omit<LavalinkHttpClientOptions, keyof LavalinkConnectionInfo>>;
    ws?: Omit<LavalinkWSClientOptions, 'userId'>;
}

export interface FetchOptions {
    cache?: boolean;
    force?: boolean;
}

export type NodeDebugEvent = {
    message: string;
} & (
    | {
          system: 'ws' | 'rest';
      }
    | {
          system: 'player';
          subsystem: 'voice' | 'track' | 'event';
          player: LavalinkPlayer;
      }
);

export type PlayerEvents = {
    disconnected: (code: number, reason: string, byRemote: boolean) => void;
    updated: () => void;
    trackStart: (track: Track) => void;
    trackEnd: (track: Track, reason: TrackEndReason) => void;
    trackException: (track: Track, exception: TrackException) => void;
    trackStuck: (track: Track, thresholdMs: number) => void;
};

export type PlayerVoiceEvents = {
    channelJoin: (channelId: string) => void;
    channelLeave: (channelId: string) => void;
    channelMove: (from: string, to: string) => void;
};

export interface NodeEvents {
    debug: (event: NodeDebugEvent) => void;
    error: (error: Error) => void;
    ready: (event: LavalinkWSClientReadyEvent) => void;
    connected: (event: LavalinkWSClientConnectedEvent) => void;
    disconnected: (event: LavalinkWSClientDisconnectedEvent) => void;
    message: (message: LavalinkWSMessage) => void;
    pluginMessage: (op: string, message: Record<string, unknown>) => void;
    request: (event: LavalinkRequestEvent) => void;
    trackStuck: (
        player: LavalinkPlayer,
        data: { track: Track; thresholdMs: number },
    ) => void;
    trackException: (
        player: LavalinkPlayer,
        data: { track: Track; exception: TrackException },
    ) => void;
}

export interface PlayerManager<TNode extends LavalinkNode = LavalinkNode> {
    get cache(): Map<string, LavalinkPlayer<TNode>>;
    has(guild: Identifiable): boolean;
    resolve(guild: Identifiable): LavalinkPlayer<TNode> | undefined;
    fetch(cache?: boolean): Promise<LavalinkPlayer<TNode>[]>;
    fetch(
        guild: Identifiable,
        options?: FetchOptions,
    ): Promise<LavalinkPlayer<TNode> | undefined>;
    create(guild: Identifiable): LavalinkPlayer<TNode>;
    destroy(guild: Identifiable, force?: boolean): Promise<boolean>;
    destroy(): Promise<number>;
    handleVoiceUpdate(
        update: VoiceStateUpdate | VoiceServerUpdate,
    ): Promise<boolean>;
}
