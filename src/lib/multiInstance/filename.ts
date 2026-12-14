import { settings } from '#src/lib/util/settings';

/**
 * Injective, filename-safe encoding for instance IDs so distinct IDs
 * (for example `a.b` and `a_b`) never collapse to the same filename.
 */
export function encodeInstanceId(id: string): string {
    return id.replace(
        /[^a-zA-Z0-9-]/g,
        (ch): string => `_${ch.codePointAt(0)!.toString(16)}_`,
    );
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
