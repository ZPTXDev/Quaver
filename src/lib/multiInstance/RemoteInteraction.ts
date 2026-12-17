import type { QuaverClient } from '#src/lib/QuaverClient';
import type { AllInteractions, QuaverInteraction } from '#src/lib/interactions';
import {
    type APIApplicationCommandOptionChoice,
    type APIMessageTopLevelComponent,
    ApplicationCommandOptionType,
    ComponentType,
    ContainerComponent,
    type Guild,
    type GuildBasedChannel,
    type GuildMember,
    Message,
    PermissionsBitField,
    type Role,
    type Snowflake,
    type User,
} from 'discord.js';
import {
    normalizeAutocompleteChoices,
    serializeMessagePayload,
    serializeModal,
} from './serialization';
import type {
    InteractionActionRequest,
    InteractionActionResponse,
    SerializedAttachment,
    SerializedCommandOption,
    SerializedInteraction,
    SerializedMessageSnapshot,
} from './types';

export type ActionSender = (
    request: InteractionActionRequest,
) => Promise<InteractionActionResponse>;

function flattenOptions(
    options: SerializedCommandOption[],
): SerializedCommandOption[] {
    const flat: SerializedCommandOption[] = [];
    for (const opt of options) {
        if (
            (opt.type === ApplicationCommandOptionType.Subcommand ||
                opt.type === ApplicationCommandOptionType.SubcommandGroup) &&
            opt.options
        ) {
            flat.push(...flattenOptions(opt.options));
        } else {
            flat.push(opt);
        }
    }
    return flat;
}

export class RemoteInteractionOptions {
    public readonly data: SerializedCommandOption[];
    private readonly flat: SerializedCommandOption[];
    private readonly guild: Guild | null;
    private readonly client: QuaverClient;

    constructor(
        options: SerializedCommandOption[],
        guild: Guild | null,
        client: QuaverClient,
    ) {
        this.data = options;
        this.flat = flattenOptions(options);
        this.guild = guild;
        this.client = client;
    }

    private find(name: string): SerializedCommandOption | undefined {
        return this.flat.find((opt): boolean => opt.name === name);
    }

    getString(name: string, required?: boolean): string | null {
        const opt = this.find(name);
        if (typeof opt?.value === 'string') return opt.value;
        if (required) throw new Error(`Missing required string option: ${name}`);
        return null;
    }

    getInteger(name: string, required?: boolean): number | null {
        const opt = this.find(name);
        if (typeof opt?.value === 'number') return opt.value;
        if (required) throw new Error(`Missing required integer option: ${name}`);
        return null;
    }

    getNumber(name: string, required?: boolean): number | null {
        const opt = this.find(name);
        if (typeof opt?.value === 'number') return opt.value;
        if (required) throw new Error(`Missing required number option: ${name}`);
        return null;
    }

    getBoolean(name: string, required?: boolean): boolean | null {
        const opt = this.find(name);
        if (typeof opt?.value === 'boolean') return opt.value;
        if (required) throw new Error(`Missing required boolean option: ${name}`);
        return null;
    }

    getAttachment(name: string, required?: boolean): SerializedAttachment | null {
        const opt = this.find(name);
        if (opt?.attachment) return opt.attachment;
        if (required) {
            throw new Error(`Missing required attachment option: ${name}`);
        }
        return null;
    }

    getChannel(name: string, required?: boolean): GuildBasedChannel | null {
        const opt = this.find(name);
        const id = typeof opt?.value === 'string' ? opt.value : null;
        const channel = id ? (this.guild?.channels.cache.get(id) ?? null) : null;
        if (!channel && required) {
            throw new Error(`Missing required channel option: ${name}`);
        }
        return channel;
    }

    getRole(name: string, required?: boolean): Role | null {
        const opt = this.find(name);
        const id = typeof opt?.value === 'string' ? opt.value : null;
        const role = id ? (this.guild?.roles.cache.get(id) ?? null) : null;
        if (!role && required) {
            throw new Error(`Missing required role option: ${name}`);
        }
        return role;
    }

    getUser(name: string, required?: boolean): User | null {
        const opt = this.find(name);
        const id = typeof opt?.value === 'string' ? opt.value : null;
        const user = id ? (this.client.users.cache.get(id) ?? null) : null;
        if (!user && required) {
            throw new Error(`Missing required user option: ${name}`);
        }
        return user;
    }

    getMember(name: string): GuildMember | null {
        const opt = this.find(name);
        const id = typeof opt?.value === 'string' ? opt.value : null;
        return id ? (this.guild?.members.cache.get(id) ?? null) : null;
    }

    getSubcommand(required?: boolean): string | null {
        for (const opt of this.data) {
            if (opt.type === ApplicationCommandOptionType.Subcommand) {
                return opt.name;
            }
            if (
                opt.type === ApplicationCommandOptionType.SubcommandGroup &&
                opt.options
            ) {
                const sub = opt.options.find(
                    (child): boolean =>
                        child.type === ApplicationCommandOptionType.Subcommand,
                );
                if (sub) return sub.name;
            }
        }
        if (required) throw new Error('No subcommand specified');
        return null;
    }

    getSubcommandGroup(required?: boolean): string | null {
        const group = this.data.find(
            (opt): boolean =>
                opt.type === ApplicationCommandOptionType.SubcommandGroup,
        );
        if (group) return group.name;
        if (required) throw new Error('No subcommand group specified');
        return null;
    }

    getFocused(
        getFull?: boolean,
    ): string | { name: string; value: string; focused: true } {
        const focused = this.flat.find((opt): boolean => Boolean(opt.focused));
        const val = typeof focused?.value === 'string' ? focused.value : '';
        if (getFull) {
            return {
                name: focused?.name ?? '',
                value: val,
                focused: true,
            };
        }
        return val;
    }
}

export class RemoteModalFields {
    private readonly values: Record<string, string>;

    constructor(values: Record<string, string>) {
        this.values = values;
    }

    getTextInputValue(customId: string): string {
        if (!(customId in this.values)) {
            throw new Error(`Modal field not found: ${customId}`);
        }
        return this.values[customId];
    }
}

function reconstructComponent(raw: APIMessageTopLevelComponent): unknown {
    if (raw.type === ComponentType.Container) {
        return new ContainerComponent(raw);
    }
    return raw;
}

function createProxyMessage(
    messageId: Snowflake,
    channelId: Snowflake | null,
    guildId: Snowflake | null,
    interactionId: Snowflake,
    sendAction: ActionSender,
    snapshot?: SerializedMessageSnapshot,
): Message {
    const proxy = Object.create(Message.prototype) as Record<string, unknown>;
    proxy.id = messageId;
    proxy.channelId = channelId;
    proxy.guildId = guildId;
    proxy.interactionMetadata = snapshot?.interactionMetadata ?? null;
    proxy.components = snapshot
        ? snapshot.components.map(reconstructComponent)
        : [];
    proxy.edit = async (payload: unknown): Promise<Message> => {
        const res = await sendAction({
            interactionId,
            action: 'editMessage',
            messageId,
            payload: serializeMessagePayload(payload),
        });
        if (!res.ok) {
            throw new Error(res.error ?? 'Failed to edit remote message');
        }
        return proxy as unknown as Message;
    };
    return proxy as unknown as Message;
}

export interface RemoteInteractionContext {
    client: QuaverClient;
    guild: Guild | null;
    channel: GuildBasedChannel | null;
    member: GuildMember | null;
    user: User;
    sendAction: ActionSender;
}

export function createRemoteInteraction(
    serialized: SerializedInteraction,
    ctx: RemoteInteractionContext,
): QuaverInteraction<AllInteractions> {
    const remoteMessage = serialized.message
        ? createProxyMessage(
              serialized.message.id,
              serialized.message.channelId,
              serialized.message.guildId,
              serialized.id,
              ctx.sendAction,
              serialized.message,
          )
        : undefined;

    const appPermissions = serialized.appPermissionsBitfield
        ? new PermissionsBitField(BigInt(serialized.appPermissionsBitfield))
        : new PermissionsBitField();
    const memberPermissions = serialized.memberPermissionsBitfield
        ? new PermissionsBitField(BigInt(serialized.memberPermissionsBitfield))
        : new PermissionsBitField();

    const remote: Record<string, unknown> = {
        __isRemote: true,
        id: serialized.id,
        token: serialized.token,
        applicationId: serialized.applicationId,
        client: ctx.client,
        guild: ctx.guild,
        guildId: serialized.guildId,
        channel: ctx.channel,
        channelId: serialized.channelId,
        member: ctx.member,
        user: ctx.user,
        commandName: serialized.commandName,
        customId: serialized.customId,
        values: serialized.values ?? [],
        message: remoteMessage,
        appPermissions,
        memberPermissions,
        locale: serialized.locale,
        guildLocale: serialized.guildLocale,
        createdTimestamp: serialized.createdTimestamp,
        replied: serialized.replied,
        deferred: serialized.deferred,
        options: new RemoteInteractionOptions(
            serialized.options ?? [],
            ctx.guild,
            ctx.client,
        ),
        fields: new RemoteModalFields(serialized.fields ?? {}),
        isChatInputCommand: (): boolean =>
            serialized.kind === 'chatInputCommand',
        isCommand: (): boolean => serialized.kind === 'chatInputCommand',
        isContextMenuCommand: (): boolean => false,
        isMessageContextMenuCommand: (): boolean => false,
        isUserContextMenuCommand: (): boolean => false,
        isAutocomplete: (): boolean => serialized.kind === 'autocomplete',
        isButton: (): boolean => serialized.kind === 'button',
        isAnySelectMenu: (): boolean =>
            serialized.kind === 'stringSelectMenu' ||
            serialized.kind === 'roleSelectMenu',
        isChannelSelectMenu: (): boolean => false,
        isMentionableSelectMenu: (): boolean => false,
        isUserSelectMenu: (): boolean => false,
        isStringSelectMenu: (): boolean =>
            serialized.kind === 'stringSelectMenu',
        isRoleSelectMenu: (): boolean => serialized.kind === 'roleSelectMenu',
        isModalSubmit: (): boolean => serialized.kind === 'modalSubmit',
        isMessageComponent: (): boolean =>
            serialized.kind === 'button' ||
            serialized.kind === 'stringSelectMenu' ||
            serialized.kind === 'roleSelectMenu',
        isRepliable: (): boolean => serialized.kind !== 'autocomplete',
        isFromMessage: (): boolean => Boolean(serialized.isFromMessage),
        inGuild: (): boolean => Boolean(serialized.guildId),
        inCachedGuild: (): boolean => Boolean(ctx.guild),
    };

    const syncState = (res: InteractionActionResponse): void => {
        if (res.replied !== undefined) remote.replied = res.replied;
        if (res.deferred !== undefined) remote.deferred = res.deferred;
    };

    const toMessageIfPresent = (
        res: InteractionActionResponse,
    ): Message | undefined => {
        if (!res.messageId) return undefined;
        return createProxyMessage(
            res.messageId,
            res.channelId ?? serialized.channelId,
            res.guildId ?? serialized.guildId,
            serialized.id,
            ctx.sendAction,
        );
    };

    const performAction = async (
        action: InteractionActionRequest['action'],
        extra: Partial<InteractionActionRequest> = {},
    ): Promise<InteractionActionResponse> => {
        const res = await ctx.sendAction({
            interactionId: serialized.id,
            action,
            ...extra,
        });
        syncState(res);
        if (!res.ok) {
            throw new Error(res.error ?? `Remote action ${action} failed`);
        }
        return res;
    };

    remote.reply = async (payload: unknown): Promise<Message | undefined> => {
        const res = await performAction('reply', {
            payload: serializeMessagePayload(payload),
        });
        return toMessageIfPresent(res);
    };

    remote.deferReply = async (
        payload?: unknown,
    ): Promise<Message | undefined> => {
        const res = await performAction('deferReply', {
            payload: serializeMessagePayload(payload),
        });
        return toMessageIfPresent(res);
    };

    remote.editReply = async (
        payload: unknown,
    ): Promise<Message | undefined> => {
        const res = await performAction('editReply', {
            payload: serializeMessagePayload(payload),
        });
        return toMessageIfPresent(res);
    };

    remote.followUp = async (
        payload: unknown,
    ): Promise<Message | undefined> => {
        const res = await performAction('followUp', {
            payload: serializeMessagePayload(payload),
        });
        return toMessageIfPresent(res);
    };

    remote.update = async (payload: unknown): Promise<Message | undefined> => {
        const res = await performAction('update', {
            payload: serializeMessagePayload(payload),
        });
        return toMessageIfPresent(res);
    };

    remote.deferUpdate = async (
        payload?: unknown,
    ): Promise<Message | undefined> => {
        const res = await performAction('deferUpdate', {
            payload: serializeMessagePayload(payload),
        });
        return toMessageIfPresent(res);
    };

    remote.deleteReply = async (): Promise<void> => {
        await performAction('deleteReply');
    };

    remote.fetchReply = async (): Promise<Message> => {
        const res = await performAction('fetchReply');
        if (!res.messageId) {
            throw new Error('Remote fetchReply did not return a message ID');
        }
        return createProxyMessage(
            res.messageId,
            res.channelId ?? serialized.channelId,
            res.guildId ?? serialized.guildId,
            serialized.id,
            ctx.sendAction,
        );
    };

    remote.showModal = async (modal: unknown): Promise<void> => {
        await performAction('showModal', { modal: serializeModal(modal) });
    };

    remote.respond = async (
        choices: readonly APIApplicationCommandOptionChoice[],
    ): Promise<void> => {
        await performAction('respond', {
            choices: normalizeAutocompleteChoices(choices),
        });
    };

    return remote as unknown as QuaverInteraction<AllInteractions>;
}
