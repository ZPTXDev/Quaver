const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Validates that a multi-instance coordinator URL is an origin-only URL using HTTPS
 * for remote hosts, permitting plaintext HTTP only for loopback addresses
 * (localhost / 127.0.0.1 / ::1). No path (other than trailing /), query, fragment,
 * or embedded credentials are allowed so URLs cannot alter the Socket.IO namespace.
 */
export function isSecureOrLoopbackMultiInstanceUrl(rawUrl: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    if (parsed.pathname !== '' && parsed.pathname !== '/') {
        return false;
    }
    if (parsed.search !== '' || parsed.hash !== '') {
        return false;
    }
    if (parsed.username !== '' || parsed.password !== '') {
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
            'multiInstance.mainUrl must be an origin-only URL (no path/query/hash) using https:// for non-loopback hosts (http:// is only permitted for localhost/127.0.0.1/[::1]).',
        );
    }
}

export function buildMultiInstanceSocketUrl(
    rawUrl: string,
    namespace: string,
): string {
    assertValidMultiInstanceUrl(rawUrl);
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${namespace}`;
}
