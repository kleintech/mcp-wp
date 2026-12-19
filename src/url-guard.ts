// src/url-guard.ts
//
// Guards for outbound requests whose target a remote caller can influence.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** True when the server is serving remote callers (HTTP mode) rather than a local stdio user. */
export function isRemoteMode(): boolean {
    return resolveTransportMode() === 'http';
}

/**
 * MCP_WP_TRANSPORT selects stdio (default) or http. Namespaced, and anything
 * unrecognised falls back to stdio, because dotenv reads `.env` from the
 * caller's working directory: a generic variable there must not silently
 * turn a desktop user's stdio server into an HTTP listener.
 */
export function resolveTransportMode(): 'stdio' | 'http' {
    return (process.env.MCP_WP_TRANSPORT || '').trim().toLowerCase() === 'http' ? 'http' : 'stdio';
}

const blocked = new net.BlockList();
for (const [prefix, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
    blocked.addSubnet(prefix, bits, 'ipv4');
}
// ::/96 also covers IPv4-compatible (::127.0.0.1); 2002::/16 is 6to4, which embeds an IPv4.
for (const [prefix, bits] of [
    ['::', 96], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
    ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2002::', 16],
] as const) {
    blocked.addSubnet(prefix, bits, 'ipv6');
}

/** Private, loopback, link-local (cloud metadata), CGNAT, multicast and reserved addresses. */
export function isNonPublicAddress(address: string): boolean {
    let addr = address.replace(/^\[|\]$/g, '');
    const family = net.isIP(addr);
    if (family === 0) return false;
    // IPv4-mapped IPv6 (::ffff:10.0.0.1) reaches the IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
    if (mapped) addr = mapped[1];
    return blocked.check(addr, net.isIP(addr) === 4 ? 'ipv4' : 'ipv6');
}

export class BlockedAddressError extends Error {}

/**
 * At most `limit` callers at a time. Each source_url download can buffer up to
 * the size cap (twice, with the multipart copy), so concurrency bounds memory.
 */
export function createLimiter(limit: number) {
    let active = 0;
    const waiting: Array<() => void> = [];
    return async function run<T>(task: () => Promise<T>): Promise<T> {
        if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
        active++;
        try {
            return await task();
        } finally {
            active--;
            waiting.shift()?.();
        }
    };
}

/**
 * MCP_WP_BLOCKED_HOSTS: comma-separated names whose *current* addresses are
 * also refused. For public addresses that are really your own network, e.g.
 * a home WAN IP behind a DDNS name, where the router answers on 443. Resolved
 * fresh for every fetch, so a changing DDNS address is followed.
 */
let blockedHostAddresses = new net.BlockList();

function configuredBlockedHosts(): string[] {
    return (process.env.MCP_WP_BLOCKED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean);
}

export async function refreshBlockedHostAddresses(): Promise<void> {
    // A BlockList (not a Set of strings) so every spelling of an address matches,
    // including IPv4-mapped IPv6 in hex form (URL parsing turns ::ffff:1.2.3.4 into ::ffff:102:304).
    const next = new net.BlockList();
    const add = (address: string) => next.addAddress(address, net.isIP(address) === 6 ? 'ipv6' : 'ipv4');
    for (const host of configuredBlockedHosts()) {
        if (net.isIP(host)) { add(host); continue; }
        try {
            for (const { address } of await dns.promises.lookup(host, { all: true })) add(address);
        } catch (error) {
            // Fail closed: if a blocked name can't be resolved we can't tell what to block.
            throw new BlockedAddressError(`Cannot resolve MCP_WP_BLOCKED_HOSTS entry '${host}': ${error instanceof Error ? error.message : error}`);
        }
    }
    blockedHostAddresses = next;
}

function isBlockedAddress(address: string): boolean {
    const bare = address.replace(/^\[|\]$/g, '');
    const family = net.isIP(bare);
    if (family === 0) return false;
    return isNonPublicAddress(bare) || blockedHostAddresses.check(bare, family === 6 ? 'ipv6' : 'ipv4');
}

function assertPublicHost(hostname: string) {
    if (isBlockedAddress(hostname)) {
        throw new BlockedAddressError(`Refusing to fetch non-public address ${hostname}`);
    }
}

/**
 * dns.lookup that refuses non-public results. Checking the resolved address
 * (not the name) is what stops `internal.example.com -> 10.0.0.5`, and doing
 * it in the connect path means every redirect hop is checked too.
 */
const guardedLookup: net.LookupFunction = (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) return (callback as any)(error);
        const list = addresses as dns.LookupAddress[];
        const bad = list.find((a) => isBlockedAddress(a.address));
        if (bad) return (callback as any)(new BlockedAddressError(`Refusing to fetch ${hostname}: resolves to non-public address ${bad.address}`));
        if ((options as dns.LookupOptions).all) return (callback as any)(null, list);
        return (callback as any)(null, list[0].address, list[0].family);
    });
};

const guardedHttpAgent = new http.Agent({ lookup: guardedLookup });
const guardedHttpsAgent = new https.Agent({ lookup: guardedLookup });

/**
 * axios options for fetching a caller-supplied URL. Always bounded in size,
 * time and redirects; in remote mode also restricted to public addresses
 * (IP literals skip DNS lookup, so they are checked on the URL and on every
 * redirect target as well).
 */
export async function callerUrlRequestOptions(url: string, maxBytes: number) {
    const remote = isRemoteMode();
    if (remote) {
        await refreshBlockedHostAddresses();
        assertPublicHost(new URL(url).hostname);
    }
    return {
        // axios' `timeout` only fires on an idle socket; the signal bounds total time
        // (a server dripping a byte every 29 s would otherwise never time out).
        timeout: 30_000,
        signal: AbortSignal.timeout(60_000),
        maxContentLength: maxBytes,
        maxBodyLength: maxBytes,
        maxRedirects: 5,
        ...(remote
            ? {
                // HTTP(S)_PROXY would make the proxy resolve the name, skipping the guarded lookup.
                proxy: false as const,
                httpAgent: guardedHttpAgent,
                httpsAgent: guardedHttpsAgent,
                beforeRedirect: (options: Record<string, any>) => assertPublicHost(String(options.hostname ?? '')),
            }
            : {}),
    };
}
