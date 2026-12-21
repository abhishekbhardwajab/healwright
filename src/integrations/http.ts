import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isPrivateAddress } from '../net/address.js';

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
  /** Text, or bytes (file uploads). */
  body?: string | Buffer;
  /** Read up to this many bytes of the reply (default 64 KB). */
  maxBytes?: number;
}

export class NetworkError extends Error {}

/** A response read as it arrives (server-sent events, long replies). */
export interface HttpStream {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The body in chunks, as they arrive. Ends when the server closes it, close() is called, or the byte limit is reached. */
  chunks: AsyncIterable<Buffer>;
  /** Stops reading and drops the connection. */
  close(): void;
}

export interface HttpStreamRequest extends Omit<HttpRequest, 'method'> {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Close the stream after this many bytes (default 8 MB). */
  maxBytes?: number;
  /** Drop the connection when no data arrives for this long (default: the client's timeout). */
  idleMs?: number;
}

export interface HttpClient {
  request(url: string, req?: HttpRequest): Promise<HttpResponse>;
  /**
   * Same guards as request(), but the body is handed over as it arrives
   * instead of buffered: for MCP servers, which answer with server-sent events.
   */
  open?(url: string, req?: HttpStreamRequest): Promise<HttpStream>;
  /** Throws NetworkError when the URL can never be used (bad scheme, credentials, private literal address). */
  checkUrl(url: string): URL;
  /** True when an administrator allow-listed this URL's host (INTEGRATION_ALLOWED_HOSTS). */
  isAllowListed(url: URL): boolean;
}

const MAX_BODY = 64 * 1024;

export { isPrivateAddress } from '../net/address.js';

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** DNS lookup that refuses private answers at connect time (unless the host is allow-listed). */
function guardedLookup(u: URL, trusted: boolean) {
  return (hostname: string, opts: object, cb: LookupCb) => {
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

  const open = (raw: string, req: HttpStreamRequest = {}): Promise<HttpStream> => new Promise((resolve, reject) => {
    let u: URL;
    try { u = checkUrl(raw); } catch (e) { reject(e); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const body = req.body;
    const limit = req.maxBytes ?? 8 * 1024 * 1024;
    const r = lib.request(u, {
      method: req.method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: { 'user-agent': 'healwright/1', ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}), ...req.headers },
      lookup: guardedLookup(u, isAllowed(u)) as never,
      timeout: req.idleMs ?? policy.timeoutMs ?? 10_000,
    }, (res) => {
      let size = 0;
      const chunks = (async function* () {
        try {
          for await (const c of res as AsyncIterable<Buffer>) {
            size += c.length;
            if (size > limit) { yield c.subarray(0, Math.max(0, c.length - (size - limit))); break; }
            yield c;
          }
        } catch (e) {
          const err = e as NodeJS.ErrnoException;
          throw new NetworkError(err.code === 'ETIMEDOUT' ? `${u.host} sent nothing for too long` : `Reading the reply from ${u.host} failed: ${err.code ?? err.message}`);
        } finally {
          r.destroy();
        }
      })();
      resolve({ status: res.statusCode ?? 0, headers: res.headers, chunks, close: () => { res.destroy(); r.destroy(); } });
    });
    r.on('timeout', () => r.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    r.on('error', (e: NodeJS.ErrnoException) => reject(new NetworkError(e.code === 'EPRIVATE' ? e.message : `Could not reach ${u.host}: ${e.code ?? e.message}`)));
    if (body !== undefined) r.write(body);
    r.end();
  });

  return { request, open, checkUrl, isAllowListed: isAllowed };
}
