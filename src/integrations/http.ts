import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

/**
 * Outbound HTTP for integrations, with server-side request forgery guards.
 *
 * Integration URLs are typed in by workspace owners, so the studio must not
 * become a way to reach its own network. By default a target must be https on
 * a public address: the DNS answer is checked at connect time (inside the
 * socket's lookup, so a name cannot resolve to a public address when checked
 * and a private one when used), redirects are not followed, and responses are
 * read only up to a small limit. Hosts in `allowedHosts` (exact "host" or
 * "host:port") skip the address check and may use plain http: that is how a
 * self-hosted Jira on the company network, or a test server, is allowed.
 */
export interface NetPolicy {
  /** Lower-case "host" or "host:port" entries that may be private and may use http. */
  allowedHosts?: string[];
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** Up to 64 KB of the body (or HttpRequest.maxBytes). */
  text: string;
}

export interface HttpRequest {
  method?: 'GET' | 'POST' | 'PUT';
  headers?: Record<string, string>;
  body?: string;
  /** Read up to this many bytes of the reply (default 64 KB). */
  maxBytes?: number;
}

export class NetworkError extends Error {}

export interface HttpClient {
  request(url: string, req?: HttpRequest): Promise<HttpResponse>;
  /** Throws NetworkError when the URL can never be used (bad scheme, credentials, private literal address). */
  checkUrl(url: string): URL;
  /** True when an administrator allow-listed this URL's host (INTEGRATION_ALLOWED_HOSTS). */
  isAllowListed(url: URL): boolean;
}

const MAX_BODY = 64 * 1024;

/** True for loopback, private, link-local, CGNAT, multicast, reserved and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && ip.split('.')[2] === '0')
      || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    const x = ip.toLowerCase().replace(/^\[|\]$/g, '');
    if (x === '::' || x === '::1') return true;
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(x)) return true; // mapped, hex form: treat as private
    const first = parseInt(x.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 /* fc00::/7 */ || (first & 0xffc0) === 0xfe80 /* fe80::/10 */ || (first & 0xff00) === 0xff00 /* multicast */
      || x.startsWith('64:ff9b:') || x.startsWith('2001:db8:') || x.startsWith('100::');
  }
  return true; // not an address at all: refuse
}

export function createHttpClient(policy: NetPolicy = {}): HttpClient {
  const allowed = new Set((policy.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
  const isAllowed = (u: URL) => allowed.has(u.hostname.toLowerCase().replace(/^\[|\]$/g, '')) || allowed.has(u.host.toLowerCase());

  const checkUrl = (raw: string): URL => {
    let u: URL;
    try { u = new URL(raw); } catch { throw new NetworkError('Not a valid URL'); }
    if (u.username || u.password) throw new NetworkError('Put credentials in the secret fields, not in the URL');
    const trusted = isAllowed(u);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && trusted)) throw new NetworkError(`${u.host} must use https`);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!trusted && (isIP(host) ? isPrivateAddress(host) : /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host))) {
      throw new NetworkError(`${u.host} is a private address. An administrator can allow it with INTEGRATION_ALLOWED_HOSTS.`);
    }
    return u;
  };

  const request = (raw: string, req: HttpRequest = {}): Promise<HttpResponse> => new Promise((resolve, reject) => {
    let u: URL;
    try { u = checkUrl(raw); } catch (e) { reject(e); return; }
    const trusted = isAllowed(u);
    const lib = u.protocol === 'https:' ? https : http;
    const lookup = (hostname: string, opts: object, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
      dnsLookup(hostname, { ...opts, all: true }, (err, addrs) => {
        if (err) return cb(err, '', 0);
        const list = addrs as LookupAddress[];
        if (!trusted && list.some((a) => isPrivateAddress(a.address))) {
          return cb(Object.assign(new Error(`${u.host} resolves to a private address`), { code: 'EPRIVATE' }), '', 0);
        }
        if ((opts as { all?: boolean }).all) return cb(null, list);
        cb(null, list[0].address, list[0].family);
      });
    };
    const body = req.body;
    const r = lib.request(u, {
      method: req.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: { 'user-agent': 'healwright-alerts/1', ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}), ...req.headers },
      lookup: lookup as never,
      timeout: policy.timeoutMs ?? 10_000,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const limit = req.maxBytes ?? MAX_BODY;
      res.on('data', (c: Buffer) => { if (size < limit) { chunks.push(c); size += c.length; } });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).subarray(0, limit).toString('utf8') }));
      res.on('error', (e) => reject(new NetworkError(`Reading the reply from ${u.host} failed: ${e.message}`)));
    });
    r.on('timeout', () => r.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    // Only the host goes into the message: the path of a webhook URL is itself a secret.
    r.on('error', (e: NodeJS.ErrnoException) => reject(new NetworkError(e.code === 'EPRIVATE' ? e.message : `Could not reach ${u.host}: ${e.code ?? e.message}`)));
    if (body !== undefined) r.write(body);
    r.end();
  });

  return { request, checkUrl, isAllowListed: isAllowed };
}
