import { settings } from '#src/lib/util/settings';
import { createHash } from 'node:crypto';

const MAX_ENCODED_ID_LENGTH = 64;

/**
 * Injective, bounded, case-insensitive-safe, filename-safe encoding for instance IDs
 * so distinct IDs (including case-only differences) never collapse to the same filename
 * or exceed filesystem filename limits.
 */
export function encodeInstanceId(id: string): string {
    const encoded = id.replace(
        /[^a-z0-9-]/g,
        (ch): string => `_${ch.codePointAt(0)!.toString(16)}_`,
    );
    if (encoded.length <= MAX_ENCODED_ID_LENGTH) {
        return encoded;
    }
    const digest = createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16);
    const prefixLength = MAX_ENCODED_ID_LENGTH - digest.length - 3;
    return `h.${encoded.slice(0, prefixLength)}.${digest}`;
}

export function getSecondaryInstanceFileSuffix(): string | null {
    if (
        !settings.multiInstance?.enabled ||
        settings.multiInstance.role !== 'secondary'
    ) {
        return null;
    }
    const id = settings.multiInstance.id;
    if (!id) return null;
    return encodeInstanceId(id);
}
