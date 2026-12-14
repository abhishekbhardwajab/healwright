import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { isPrivateAddress } from '../net/address.js';

/**
 * A small SMTP client for alert email: STARTTLS or implicit TLS, AUTH PLAIN or
 * LOGIN, one message to a few recipients. Written here rather than pulled in
 * as a dependency because it only needs to do this one thing.
 *
 * The mail server is typed in by a workspace owner, so the same rules as the
 * HTTP client apply: a public address unless an administrator allow-listed
 * the host, checked on the address actually connected to.
 */

export class SmtpError extends Error {
  constructor(message: string, readonly retryable = false, readonly code?: number) { super(message); }
}

export interface SmtpOptions {
  host: string;
  port: number;
  /** starttls (port 587), tls (port 465) or none (allow-listed relays only). */
  security: 'starttls' | 'tls' | 'none';
  username?: string;
  password?: string;
  /** Host is allow-listed: may be private and may skip TLS. */
  trusted: boolean;
  timeoutMs?: number;
  /** Tests: accept the test server's self-signed certificate. */
  rejectUnauthorized?: boolean;
}

export interface MailMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
}

export const EMAIL_RE = /^[^\s@<>()",;:\\[\]]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** Header values: never a line break (header injection). */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** RFC 2047 encoded-word for non-ASCII subjects. */
export function encodeHeader(s: string): string {
  const v = oneLine(s);
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
}

const b64lines = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');

export function buildMessage(m: MailMessage, domain: string): string {
  const boundary = `hw-${randomUUID()}`;
  const headers = [
    `From: ${oneLine(m.from)}`,
    `To: ${m.to.map(oneLine).join(', ')}`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    'X-Mailer: healwright',
  ];
  const body = m.html
    ? [
      `Content-Type: multipart/alternative; boundary="${boundary}"`, '',
      `--${boundary}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(m.text),
      `--${boundary}`, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(m.html),
      `--${boundary}--`, '',
    ]
    : ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(m.text), ''];
  return [...headers, ...body].join('\r\n');
}

/** Resolves the host and refuses private addresses unless trusted. Returns the address to connect to. */
async function resolve(host: string, trusted: boolean): Promise<string> {
  if (net.isIP(host)) {
    if (!trusted && isPrivateAddress(host)) throw new SmtpError(`${host} is a private address. An administrator can allow it with INTEGRATION_ALLOWED_HOSTS.`);
    return host;
  }
  let addrs: string[];
  try { addrs = (await lookup(host, { all: true })).map((a) => a.address); } catch { throw new SmtpError(`Cannot find the mail server ${host}`, true); }
  if (!addrs.length) throw new SmtpError(`Cannot find the mail server ${host}`, true);
  if (!trusted && addrs.some(isPrivateAddress)) throw new SmtpError(`${host} is on a private network. An administrator can allow it with INTEGRATION_ALLOWED_HOSTS.`);
  return addrs[0];
}

class Conn {
  private buf = '';
  private waiters: Array<(line: { code: number; text: string }) => void> = [];
  private failed?: Error;
  constructor(public sock: net.Socket, private timeoutMs: number) { this.attach(sock); }

  attach(sock: net.Socket) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.setTimeout(this.timeoutMs, () => { this.fail(new SmtpError('The mail server did not answer in time', true)); sock.destroy(); });
    sock.on('data', (d: string) => { this.buf += d; if (this.buf.length > 64 * 1024) { this.fail(new SmtpError('The mail server sent too much')); sock.destroy(); return; } this.pump(); });
    sock.on('error', (e) => this.fail(new SmtpError(`Mail server connection failed: ${e.message}`, true)));
    sock.on('close', () => this.fail(new SmtpError('The mail server closed the connection', true)));
  }

  private fail(e: Error) {
    if (this.failed) return;
    this.failed = e;
    for (const w of this.waiters.splice(0)) w({ code: -1, text: e.message });
  }

  private pump() {
    // A reply is complete at a line "NNN text" (not "NNN-text").
    for (;;) {
      const m = /^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/.exec(this.buf);
      if (!m || !this.waiters.length) return;
      this.buf = this.buf.slice(m[0].length);
      this.waiters.shift()!({ code: Number(m[1]), text: m[0].trim() });
    }
  }

  read(): Promise<{ code: number; text: string }> {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((res, rej) => { this.waiters.push((r) => (r.code < 0 ? rej(this.failed) : res(r))); this.pump(); });
  }

  async cmd(line: string, expect: number[], what: string, hide = false) {
    this.sock.write(line + '\r\n');
    const r = await this.read();
    if (!expect.includes(r.code)) {
      const text = hide ? `${r.code}` : r.text.replace(/\s+/g, ' ').slice(0, 200);
      throw new SmtpError(`${what}: the mail server answered ${text}`, r.code >= 400 && r.code < 500, r.code);
    }
    return r;
  }
}

function connect(addr: string, o: SmtpOptions): Promise<net.Socket> {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => { s.destroy(); rej(new SmtpError(`Could not connect to ${o.host}:${o.port} in time`, true)); }, o.timeoutMs ?? 10_000);
    const done = () => { clearTimeout(timer); s.removeAllListeners('error'); res(s); };
    const s: net.Socket = o.security === 'tls'
      ? tls.connect({ host: addr, port: o.port, servername: net.isIP(o.host) ? undefined : o.host, rejectUnauthorized: o.rejectUnauthorized ?? true }, done)
      : net.connect({ host: addr, port: o.port }, done);
    s.once('error', (e) => { clearTimeout(timer); rej(new SmtpError(`Could not connect to ${o.host}:${o.port}: ${e.message}`, true)); });
  });
}

/** Sends one message. Throws SmtpError (retryable for network trouble and 4xx answers). Returns the server's final reply. */
export async function sendMail(o: SmtpOptions, m: MailMessage, opts: { verifyOnly?: boolean } = {}): Promise<string> {
  if (o.security === 'none' && !o.trusted) throw new SmtpError('Mail servers outside INTEGRATION_ALLOWED_HOSTS must use TLS (STARTTLS or TLS)');
  const addr = await resolve(o.host, o.trusted);
  const c = new Conn(await connect(addr, o), o.timeoutMs ?? 15_000);
  try {
    const hello = await c.read();
    if (hello.code !== 220) throw new SmtpError(`The mail server greeted with ${hello.text.slice(0, 120)}`, true);
    const me = 'healwright.local';
    let ehlo = await c.cmd(`EHLO ${me}`, [250], 'EHLO');
    if (o.security === 'starttls') {
      if (!/STARTTLS/i.test(ehlo.text)) throw new SmtpError('The mail server does not offer STARTTLS; choose TLS (port 465) or ask an administrator');
      await c.cmd('STARTTLS', [220], 'STARTTLS');
      const secured = await new Promise<tls.TLSSocket>((res, rej) => {
        c.sock.removeAllListeners('data'); c.sock.removeAllListeners('close'); c.sock.removeAllListeners('error');
        const t = tls.connect({ socket: c.sock, servername: net.isIP(o.host) ? undefined : o.host, rejectUnauthorized: o.rejectUnauthorized ?? true }, () => res(t));
        t.once('error', (e) => rej(new SmtpError(`TLS with the mail server failed: ${e.message}`)));
      });
      c.attach(secured);
      ehlo = await c.cmd(`EHLO ${me}`, [250], 'EHLO');
    }
    if (o.username) {
      const plain = /AUTH[ =][^\n]*\bPLAIN\b/i.test(ehlo.text);
      const login = /AUTH[ =][^\n]*\bLOGIN\b/i.test(ehlo.text);
      if (plain || !login) {
        await c.cmd(`AUTH PLAIN ${Buffer.from(`\0${o.username}\0${o.password ?? ''}`).toString('base64')}`, [235], 'Sign-in', true);
      } else {
        await c.cmd('AUTH LOGIN', [334], 'Sign-in', true);
        await c.cmd(Buffer.from(o.username).toString('base64'), [334], 'Sign-in', true);
        await c.cmd(Buffer.from(o.password ?? '').toString('base64'), [235], 'Sign-in', true);
      }
    }
    if (opts.verifyOnly) { await c.cmd('QUIT', [221], 'QUIT').catch(() => {}); return 'Signed in to the mail server'; }
    const addrOf = (s: string) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim();
    await c.cmd(`MAIL FROM:<${oneLine(addrOf(m.from))}>`, [250], 'Sender');
    for (const r of m.to) await c.cmd(`RCPT TO:<${oneLine(r)}>`, [250, 251], `Recipient ${r}`);
    await c.cmd('DATA', [354], 'DATA');
    const data = buildMessage(m, o.host).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    const done = await c.cmd(`${data}\r\n.`, [250], 'Message');
    await c.cmd('QUIT', [221], 'QUIT').catch(() => {});
    return done.text.slice(0, 120);
  } finally { c.sock.destroy(); }
}
