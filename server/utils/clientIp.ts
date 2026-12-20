// Who is really calling. X-Forwarded-For is written by anyone, so it only
// counts when the direct peer is a declared reverse proxy (TRUST_PROXY), and
// the chain is read from the right: the left part is whatever the client sent.
// Shared by Express ('trust proxy') and the WebSocket upgrades, which never go
// through Express.

import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { config } from '../config.js';
import { logger } from './logger.js';

// Standard private ranges (RFC 1918, 3927, 4193, 4291), not addresses of ours.
const PRESETS: Record<string, readonly string[]> = {
  loopback: ['127.0.0.0/8', '::1'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'], // NOSONAR
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'], // NOSONAR
};

const familyOf = (ip: string) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4');

function addRange(list: BlockList, entry: string): void {
  const [address, prefix, ...rest] = entry.split('/');
  const max = isIP(address) === 6 ? 128 : 32;
  const bits = prefix === undefined ? max : Number(prefix);
  if (isIP(address) === 0 || rest.length > 0 || prefix === '' || !Number.isInteger(bits) || bits < 0 || bits > max) {
    throw new Error(`"${entry}" is not an IP address, a CIDR range, loopback, linklocal or uniquelocal`);
  }
  list.addSubnet(address, bits, familyOf(address));
}

/** Comma-separated addresses, CIDR ranges and preset names. Throws on anything else. */
export function parseTrustedProxies(spec: string): BlockList {
  const list = new BlockList();
  for (const entry of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    for (const range of PRESETS[entry.toLowerCase()] ?? [entry]) addRange(list, range);
  }
  return list;
}

export const normalizeIp = (ip: string): string => ip.trim().replace(/^::ffff:(?=\d+\.)/i, '');

const inList = (list: BlockList, ip: string): boolean => isIP(ip) !== 0 && list.check(ip, familyOf(ip));

/** Walks X-Forwarded-For from the right and stops at the first hop that is
 *  not a trusted proxy. */
export function clientIpFromChain(peer: string, forwardedFor: string | string[] | undefined, trusted: BlockList): string {
  let current = normalizeIp(peer);
  const raw = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '');
  const hops = raw.split(',').map(normalizeIp).filter(Boolean);
  while (hops.length > 0 && inList(trusted, current)) {
    const hop = hops.pop()!;
    // Not an address: nothing further left can be believed either.
    if (isIP(hop) === 0) break;
    current = hop;
  }
  return current || 'unknown';
}

function loadTrusted(): BlockList {
  try {
    return parseTrustedProxies(config.trustProxy);
  } catch (err) {
    logger.error('boot', `TRUST_PROXY ignored, only this machine is trusted: ${(err as Error).message}`);
    return parseTrustedProxies('loopback');
  }
}

const trustedProxies = loadTrusted();

/** For Express: `app.set('trust proxy', isTrustedProxy)`. */
export const isTrustedProxy = (ip: string): boolean => inList(trustedProxies, normalizeIp(ip));

export function clientIp(req: IncomingMessage): string {
  return clientIpFromChain(req.socket.remoteAddress ?? '', req.headers['x-forwarded-for'], trustedProxies);
}

const MAX_WARNED_PEERS = 5;
const warnedPeers = new Set<string>();

/** A proxy nobody declared makes every user share its address, so one person's
 *  wrong passwords can block the others: say what to set, once per proxy. */
export function warnUndeclaredProxy(req: IncomingMessage): void {
  const peer = normalizeIp(req.socket.remoteAddress ?? '');
  if (!req.headers['x-forwarded-for'] || peer === '' || isTrustedProxy(peer)) return;
  if (warnedPeers.has(peer) || warnedPeers.size >= MAX_WARNED_PEERS) return;
  warnedPeers.add(peer);
  logger.warn('http', `X-Forwarded-For from ${peer} ignored. If this is your reverse proxy, set TRUST_PROXY=loopback,${peer}`);
}

/** One client for the counters: an IPv6 customer owns a whole /64. */
export function clientKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail = ''] = ip.split('%')[0].split('::');
  const left = head.split(':').filter(Boolean);
  const right = tail.split(':').filter(Boolean);
  const zeros = new Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0');
  const groups = [...left, ...(ip.includes('::') ? zeros : []), ...right];
  return `${groups.slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16)).join(':')}::/64`;
}
