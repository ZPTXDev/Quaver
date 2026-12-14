import type { AllInteractions, QuaverInteraction } from '#src/lib/interactions';
import {
    type APIApplicationCommandOptionChoice,
    type APIMessageTopLevelComponent,
    type APIModalInteractionResponseCallbackData,
    AttachmentBuilder,
    type CommandInteractionOption,
    type Message,
} from 'discord.js';
import type {
    SerializedAttachment,
    SerializedCommandOption,
    SerializedFileAttachment,
    SerializedInteraction,
    SerializedInteractionKind,
    SerializedMessagePayload,
    SerializedMessageSnapshot,
} from './types';

function serializeCommandOptions(
    options: readonly CommandInteractionOption[],
): SerializedCommandOption[] {
    return options.map((opt): SerializedCommandOption => {
        const serialized: SerializedCommandOption = {
            name: opt.name,
            type: opt.type,
        };
        if (opt.value !== undefined) serialized.value = opt.value;
        if (opt.focused) serialized.focused = true;
        if (opt.attachment) {
            const att: SerializedAttachment = {
                id: opt.attachment.id,
                name: opt.attachment.name,
                url: opt.attachment.url,
                proxyURL: opt.attachment.proxyURL,
                size: opt.attachment.size,
                contentType: opt.attachment.contentType,
            };
            serialized.attachment = att;
        }
        if (opt.options && opt.options.length > 0) {
            serialized.options = serializeCommandOptions(opt.options);
        }
        return serialized;
    });
}

function serializeMessageSnapshot(message: Message): SerializedMessageSnapshot {
    const components: APIMessageTopLevelComponent[] = [];
    if (Array.isArray(message.components)) {
        for (const comp of message.components) {
            const raw =
                typeof (comp as { toJSON?: () => unknown }).toJSON === 'function'
                    ? (comp as { toJSON: () => APIMessageTopLevelComponent }).toJSON()
                    : (comp as unknown as APIMessageTopLevelComponent);
            components.push(raw);
        }
    }
    return {
        id: message.id,
        channelId: message.channelId,
        guildId: message.guildId,
        interactionMetadata: message.interactionMetadata?.user?.id
            ? { user: { id: message.interactionMetadata.user.id } }
            : null,
        components,
    };
}

function getInteractionKind(
    interaction: QuaverInteraction<AllInteractions>,
): SerializedInteractionKind | null {
    if (interaction.isChatInputCommand()) return 'chatInputCommand';
    if (interaction.isAutocomplete()) return 'autocomplete';
    if (interaction.isButton()) return 'button';
    if (interaction.isStringSelectMenu()) return 'stringSelectMenu';
    if (interaction.isRoleSelectMenu()) return 'roleSelectMenu';
    if (interaction.isModalSubmit()) return 'modalSubmit';
    return null;
}

function extractModalFields(
    interaction: QuaverInteraction<AllInteractions>,
): Record<string, string> {
    const fields: Record<string, string> = {};
    if (!interaction.isModalSubmit()) return fields;
    for (const [customId, field] of interaction.fields.fields) {
        if ('value' in field && typeof field.value === 'string') {
            fields[customId] = field.value;
        }
    }
    return fields;
}

export function serializeInteraction(
    interaction: QuaverInteraction<AllInteractions>,
): SerializedInteraction | null {
    const kind = getInteractionKind(interaction);
    if (!kind) return null;

    const base: SerializedInteraction = {
        id: interaction.id,
        token: interaction.token,
        applicationId: interaction.applicationId,
        kind,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        userId: interaction.user.id,
        appPermissionsBitfield: interaction.appPermissions?.bitfield.toString(),
        memberPermissionsBitfield:
            typeof interaction.memberPermissions !== 'string'
                ? interaction.memberPermissions?.bitfield.toString()
                : interaction.memberPermissions,
        locale: interaction.locale,
        guildLocale: interaction.guildLocale ?? null,
        createdTimestamp: interaction.createdTimestamp,
        replied: 'replied' in interaction ? Boolean(interaction.replied) : false,
        deferred: 'deferred' in interaction ? Boolean(interaction.deferred) : false,
    };

    if (interaction.isChatInputCommand() || interaction.isAutocomplete()) {
        base.commandName = interaction.commandName;
        base.options = serializeCommandOptions(interaction.options.data);
    } else if (
        interaction.isButton() ||
        interaction.isStringSelectMenu() ||
        interaction.isRoleSelectMenu()
    ) {
        base.customId = interaction.customId;
        if (interaction.message) {
            base.message = serializeMessageSnapshot(interaction.message);
        }
        if (interaction.isStringSelectMenu() || interaction.isRoleSelectMenu()) {
            base.values = [...interaction.values];
        }
    } else if (interaction.isModalSubmit()) {
        base.customId = interaction.customId;
        base.fields = extractModalFields(interaction);
        base.isFromMessage = interaction.isFromMessage();
        if (interaction.message) {
            base.message = serializeMessageSnapshot(interaction.message);
        }
    }

    return base;
}

function toJsonIfPossible(item: unknown): unknown {
    if (
        item &&
        typeof item === 'object' &&
        'toJSON' in item &&
        typeof (item as { toJSON?: unknown }).toJSON === 'function'
    ) {
        return (item as { toJSON: () => unknown }).toJSON();
    }
    return item;
}

function serializeFile(file: unknown): SerializedFileAttachment | null {
    if (!file || typeof file !== 'object') return null;
    const candidate = file as {
        attachment?: unknown;
        name?: string;
        description?: string;
    };
    const raw = candidate.attachment ?? file;
    let buf: Buffer | null = null;
    if (Buffer.isBuffer(raw)) {
        buf = raw;
    } else if (raw instanceof Uint8Array) {
        buf = Buffer.from(raw);
    } else if (typeof raw === 'string') {
        buf = Buffer.from(raw, 'utf8');
    }
    if (!buf) return null;
    return {
        name: candidate.name ?? 'attachment.bin',
        description: candidate.description,
        dataBase64: buf.toString('base64'),
    };
}

export function serializeMessagePayload(
    payload: unknown,
): SerializedMessagePayload {
    if (typeof payload === 'string') {
        return { content: payload };
    }
    if (!payload || typeof payload !== 'object') {
        return {};
    }
    const obj = payload as Record<string, unknown>;
    const result: SerializedMessagePayload = {};
    if (typeof obj.content === 'string') result.content = obj.content;
    if (Array.isArray(obj.embeds)) {
        result.embeds = obj.embeds.map(toJsonIfPossible);
    }
    if (Array.isArray(obj.components)) {
        result.components = obj.components.map(toJsonIfPossible);
    }
    if (Array.isArray(obj.files)) {
        const serializedFiles: SerializedFileAttachment[] = [];
        for (const f of obj.files) {
            const sf = serializeFile(f);
            if (sf) serializedFiles.push(sf);
        }
        result.files = serializedFiles;
    }
    if (typeof obj.flags === 'number' || Array.isArray(obj.flags)) {
        result.flags = obj.flags as number | number[];
    }
    if (obj.allowedMentions !== undefined) {
        result.allowedMentions = obj.allowedMentions;
    }
    if (typeof obj.withResponse === 'boolean') {
        result.withResponse = obj.withResponse;
    }
    if (typeof obj.ephemeral === 'boolean') {
        result.ephemeral = obj.ephemeral;
    }
    return result;
}

export function deserializeMessagePayload(
    payload?: SerializedMessagePayload,
): Record<string, unknown> {
    if (!payload) return {};
    const out: Record<string, unknown> = {};
    if (payload.content !== undefined) out.content = payload.content;
    if (payload.embeds !== undefined) out.embeds = payload.embeds;
    if (payload.components !== undefined) out.components = payload.components;
    if (payload.files !== undefined) {
        out.files = payload.files.map(
            (f): AttachmentBuilder =>
                new AttachmentBuilder(Buffer.from(f.dataBase64, 'base64'), {
                    name: f.name,
                    description: f.description,
                }),
        );
    }
    if (payload.flags !== undefined) out.flags = payload.flags;
    if (payload.allowedMentions !== undefined) {
        out.allowedMentions = payload.allowedMentions;
    }
    if (payload.withResponse !== undefined) {
        out.withResponse = payload.withResponse;
    }
    if (payload.ephemeral !== undefined) out.ephemeral = payload.ephemeral;
    return out;
}

export function serializeModal(
    modal: unknown,
): APIModalInteractionResponseCallbackData {
    return toJsonIfPossible(modal) as APIModalInteractionResponseCallbackData;
}

export function normalizeAutocompleteChoices(
    choices: readonly APIApplicationCommandOptionChoice[],
): APIApplicationCommandOptionChoice[] {
    return choices.map(
        (c): APIApplicationCommandOptionChoice => ({
            name: c.name,
            value: c.value,
        }),
    );
}
