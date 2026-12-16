import type { LocaleKey } from '#src/lib/locales';
import type {
    APIApplicationCommandOptionChoice,
    APIMessageTopLevelComponent,
    APIModalInteractionResponseCallbackData,
    ApplicationCommandOptionType,
    Snowflake,
} from 'discord.js';

export type MultiInstanceRole = 'main' | 'secondary';

export type SerializedInteractionKind =
    | 'chatInputCommand'
    | 'autocomplete'
    | 'button'
    | 'stringSelectMenu'
    | 'roleSelectMenu'
    | 'modalSubmit';

export interface SerializedAttachment {
    id: Snowflake;
    name: string;
    url: string;
    proxyURL: string;
    size: number;
    contentType: string | null;
}

export interface SerializedCommandOption {
    name: string;
    type: ApplicationCommandOptionType;
    value?: string | number | boolean;
    focused?: boolean;
    attachment?: SerializedAttachment;
    options?: SerializedCommandOption[];
}

export interface SerializedMessageSnapshot {
    id: Snowflake;
    channelId: Snowflake;
    guildId: Snowflake | null;
    interactionMetadata: { user: { id: Snowflake } } | null;
    components: APIMessageTopLevelComponent[];
}

export interface SerializedInteraction {
    id: Snowflake;
    token: string;
    applicationId: Snowflake;
    kind: SerializedInteractionKind;
    guildId: Snowflake | null;
    channelId: Snowflake | null;
    userId: Snowflake;
    commandName?: string;
    customId?: string;
    options?: SerializedCommandOption[];
    values?: string[];
    fields?: Record<string, string>;
    message?: SerializedMessageSnapshot;
    isFromMessage?: boolean;
    appPermissionsBitfield?: string;
    memberPermissionsBitfield?: string;
    locale: string;
    guildLocale: string | null;
    createdTimestamp: number;
    replied: boolean;
    deferred: boolean;
}

export interface SerializedFileAttachment {
    name: string;
    description?: string;
    dataBase64: string;
}

export interface SerializedMessagePayload {
    content?: string;
    embeds?: unknown[];
    components?: unknown[];
    files?: SerializedFileAttachment[];
    flags?: number | number[];
    allowedMentions?: unknown;
    withResponse?: boolean;
    ephemeral?: boolean;
}

export type InteractionActionType =
    | 'reply'
    | 'deferReply'
    | 'editReply'
    | 'followUp'
    | 'update'
    | 'deferUpdate'
    | 'deleteReply'
    | 'fetchReply'
    | 'showModal'
    | 'respond'
    | 'editMessage';

export interface InteractionActionRequest {
    interactionId: Snowflake;
    action: InteractionActionType;
    payload?: SerializedMessagePayload;
    modal?: APIModalInteractionResponseCallbackData;
    choices?: APIApplicationCommandOptionChoice[];
    messageId?: Snowflake;
}

export interface InteractionActionResponse {
    ok: boolean;
    error?: string;
    replied?: boolean;
    deferred?: boolean;
    messageId?: Snowflake;
    channelId?: Snowflake;
    guildId?: Snowflake | null;
}

export interface InstanceRegistration {
    instanceId: string;
    botUserId: Snowflake;
    botTag: string;
    guildIds: Snowflake[];
    voiceChannels: Record<Snowflake, Snowflake>;
}

export interface InstanceRegistrationAck {
    ok: boolean;
    error?: string;
}

export interface InstanceVoiceUpdate {
    guildId: Snowflake;
    channelId: Snowflake | null;
}

export interface InstanceGuildUpdate {
    guildId: Snowflake;
    joined: boolean;
}

export interface PermissionCheckRequest {
    guildId: Snowflake;
    channelId: Snowflake;
    requireSendMessages?: boolean;
}

export interface PermissionCheckResponse {
    canConnect: boolean;
}

export type DataProxyOp = 'get' | 'set' | 'unset';

export interface DataProxyRequest {
    op: DataProxyOp;
    key: string;
    item: string;
    value?: string | number | boolean;
}

export interface DataProxyResponse {
    ok: boolean;
    value?: unknown;
    error?: string;
}

export interface SmartQueueSyncPayload {
    guildId: Snowflake;
    enabled: boolean;
}

export interface InteractionCompletePayload {
    interactionId: Snowflake;
    guildId: Snowflake | null;
    ok: boolean;
    error?: string;
}

export interface DispatchAck {
    ok: boolean;
    error?: string;
}

export type RoutingDecision =
    | { kind: 'local' }
    | { kind: 'remote'; instanceId: string }
    | { kind: 'error'; localeKey: LocaleKey };

export interface InstanceStatusInfo {
    instanceId: string;
    role: MultiInstanceRole;
    botUserId: Snowflake | null;
    botTag: string;
    guildCount: number;
    activeSessions: number;
}

export interface WebGuildSummaryEntry {
    idle: boolean;
    track: string;
    channelId: Snowflake | null;
    channelName: string | null;
}

export interface WebGuildInstanceSummary extends WebGuildSummaryEntry {
    instanceId: string;
    botUserId: Snowflake | null;
    botTag: string;
    role: MultiInstanceRole;
    unavailable?: boolean;
}

export interface WebInstancesResponse {
    instances: WebGuildInstanceSummary[];
    recommendedInstanceId: string;
}

export interface WebPlayerRequest {
    guildId: Snowflake;
}

export interface WebPlayerResponse {
    ok: boolean;
    player: Record<string, unknown> | null;
    error?: string;
}

export interface WebUpdateItemPayload {
    type: string;
    value?: unknown;
}

export interface WebUpdateRequest {
    guildId: Snowflake;
    user: {
        id: Snowflake;
        username: string;
    };
    item: WebUpdateItemPayload;
    expectedVoiceChannelId?: Snowflake;
    allocationId?: Snowflake;
    timeoutMs?: number;
}

export interface WebAllocationCheckRequest {
    guildId: Snowflake;
    allocationId: Snowflake;
}

export interface WebAllocationCheckResponse {
    held: boolean;
}

export interface WebUpdateResponse {
    status: string;
    instanceId?: string;
}

export interface WebGuildSummaryRequest {
    guildIds: Snowflake[];
}

export interface WebGuildSummaryResponse {
    summaries: Record<Snowflake, WebGuildSummaryEntry>;
}

export interface WebPlaybackEventPayload {
    guildId: Snowflake;
    event: string;
    args: unknown[];
}
