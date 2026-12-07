import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { BrowserContext, Route } from 'playwright';
import { isPrivateAddress } from './address.js';

/**
 * What the recording and replay browsers may reach (server-side request forgery).
 *
 *  - "default": any http(s) site, including localhost and the company network:
 *    testing your own dev server is the point of a local studio. Cloud
 *    metadata endpoints (169.254.169.254 and friends) are always refused for
 *    top-level navigation, because nothing legitimate is ever tested there and
 *    they hand out cloud credentials.
 *  - "public": also every request the page makes (frames, redirects, scripts,
 *    fetches) is checked, and private, loopback and link-local addresses are
 *    refused unless named in `allowedHosts`. Use it for shared and hosted
 *    studios, where whoever can edit a test must not be able to look around
 *    the server's own network. Set with BROWSER_NETWORK=public.
 *
 * WebSocket connections made by pages are not intercepted; DNS answers are
 * checked when a request starts (a name that changes its answer between our
 * check and the browser's own lookup is the residual risk).
 */
export type BrowserNetworkMode = 'default' | 'public';

export interface BrowserNetworkPolicy {
  mode: BrowserNetworkMode;
  /** Hostnames ("host" or "host:port") that "public" mode still allows, e.g. an internal staging site. */
  allowedHosts?: string[];
}

/** Hostnames and addresses of cloud instance-metadata services. */
const METADATA_HOSTS = new Set([
  '169.254.169.254', '169.254.170.2', 'fd00:ec2::254', '100.100.100.200', '168.63.129.16',
  'metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data', 'instance-data.ec2.internal',
]);

const bare = (h: string) => h.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

export function isMetadataHost(hostname: string): boolean {
  return METADATA_HOSTS.has(bare(hostname));
}

export function browserNetworkFromEnv(env: NodeJS.ProcessEnv = process.env): BrowserNetworkPolicy {
  const raw = (env.BROWSER_NETWORK ?? 'default').trim().toLowerCase();
  if (raw !== 'default' && raw !== 'public') throw new Error(`BROWSER_NETWORK must be "default" or "public" (got "${raw}")`);
  return { mode: raw, allowedHosts: env.BROWSER_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean) };
}

/** Why a URL may not be loaded under this policy (literal checks only; no DNS), or undefined. */
export function blockedReason(raw: string, policy: BrowserNetworkPolicy): string | undefined {
  let u: URL;
  try { u = new URL(raw); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'ws:' && u.protocol !== 'wss:') return undefined;
  const host = bare(u.hostname);
  if (isMetadataHost(host)) return `${host} is a cloud metadata service`;
  if (policy.mode !== 'public' || allowed(u, policy)) return undefined;
  if (host === 'localhost' || host.endsWith('.localhost')) return `${host} is on this server`;
  if (isIP(host) && isPrivateAddress(host)) return `${host} is a private address`;
  return undefined;
}

const allowed = (u: URL, policy: BrowserNetworkPolicy) => {
  const list = (policy.allowedHosts ?? []).map((h) => h.toLowerCase());
  return list.includes(bare(u.hostname)) || list.includes(u.host.toLowerCase());
};

/** Throws when a navigation target is refused by the policy (literal checks). */
export function assertAllowedByPolicy(raw: string, policy: BrowserNetworkPolicy = { mode: 'default' }) {
  const why = blockedReason(raw, policy);
  if (why) throw new Error(`Navigation blocked: ${why}. ${policy.mode === 'public' ? 'An administrator can allow a host with BROWSER_ALLOWED_HOSTS.' : ''}`.trim());
}

/**
 * In "public" mode, checks every request a browser context makes, resolving
 * host names, and aborts those that reach a private network. Does nothing in
 * "default" mode (top-level navigations are checked by assertAllowedByPolicy).
 */
export async function guardContext(context: BrowserContext, policy: BrowserNetworkPolicy): Promise<void> {
  if (policy.mode !== 'public') return;
  const cache = new Map<string, { at: number; priv: boolean }>();
  const resolvesPrivate = async (host: string) => {
    const c = cache.get(host);
    if (c && Date.now() - c.at < 30_000) return c.priv;
    let priv = true;
    try { priv = (await lookup(host, { all: true })).some((a) => isPrivateAddress(a.address)); } catch { priv = false; /* unresolvable: the browser fails on its own */ }
    cache.set(host, { at: Date.now(), priv });
    return priv;
  };
  await context.route('**/*', async (route: Route) => {
    const url = route.request().url();
    let u: URL | undefined;
    try { u = new URL(url); } catch { /* data:, blob: and friends are not network requests */ }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return route.continue();
    const host = bare(u.hostname);
    const blocked = !!blockedReason(url, policy) || (!allowed(u, policy) && !isIP(host) && await resolvesPrivate(host));
    return blocked ? route.abort('blockedbyclient') : route.continue();
  });
}

/**
 * Server-side HTTP calls made for a test (API steps). They do not go through
 * the browser, so guardContext never sees them: check the literal URL, and in
 * "public" mode also where its host name resolves.
 */
export async function assertRequestAllowed(raw: string, policy: BrowserNetworkPolicy): Promise<void> {
  const why = blockedReason(raw, policy);
  if (why) throw new Error(`Request blocked: ${why}.${policy.mode === 'public' ? ' An administrator can allow a host with BROWSER_ALLOWED_HOSTS.' : ''}`);
  if (policy.mode !== 'public') return;
  const u = new URL(raw);
  const host = bare(u.hostname);
  if (allowed(u, policy) || isIP(host)) return;
  let priv = false;
  try { priv = (await lookup(host, { all: true })).some((a) => isPrivateAddress(a.address)); } catch { /* unresolvable: the request fails on its own */ }
  if (priv) throw new Error(`Request blocked: ${host} resolves to a private address. An administrator can allow a host with BROWSER_ALLOWED_HOSTS.`);
}
