const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Validates that a multi-instance coordinator URL uses HTTPS for remote hosts,
 * permitting plaintext HTTP only for loopback addresses (localhost / 127.0.0.1 / ::1).
 */
export function isSecureOrLoopbackMultiInstanceUrl(rawUrl: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    if (parsed.protocol === 'https:') {
        return true;
    }
    if (parsed.protocol === 'http:') {
        const hostname = parsed.hostname.toLowerCase();
        return LOOPBACK_HOSTS.has(hostname);
    }
    return false;
}

export function assertValidMultiInstanceUrl(rawUrl: string): void {
    if (!isSecureOrLoopbackMultiInstanceUrl(rawUrl)) {
        throw new Error(
            'multiInstance.mainUrl must use https:// for non-loopback hosts (http:// is only permitted for localhost/127.0.0.1/[::1]).',
        );
    }
}
