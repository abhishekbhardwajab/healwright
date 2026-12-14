import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isPrivateAddress } from '../net/address.js';
import type { ArchiveFile } from './archive.js';
import { SuiteError } from './types.js';

/**
 * Where uploaded suite files are kept between runs. The default keeps them in
 * a folder per tenant and suite; a hosted deployment stores them in object
 * storage behind the same two calls.
 */
export interface SuiteSourceStore {
  /** Replaces the suite's files. */
  put(tenant: string, suiteId: string, files: ArchiveFile[]): Promise<void>;
  /** Copies the suite's files into `dest` (an empty folder). False when there are none. */
  copyTo(tenant: string, suiteId: string, dest: string): Promise<boolean>;
  /** File paths, for the UI (first `limit`). */
  list(tenant: string, suiteId: string, limit?: number): Promise<string[]>;
  delete(tenant: string, suiteId: string): Promise<void>;
}

/** Writes unpacked files into `dest` (created), refusing any path that would land outside it. */
export function writeFiles(dest: string, files: ArchiveFile[]) {
  mkdirSync(dest, { recursive: true });
  for (const f of files) {
    const out = path.join(dest, ...f.path.split('/'));
    // Paths were checked on unpack; check again that nothing lands outside the folder.
    if (!out.startsWith(dest + path.sep)) throw new SuiteError(`Unsafe path ${f.path}`);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, f.data, { mode: f.executable ? 0o755 : 0o644 });
  }
}

const safeId = (s: string) => { if (!/^[a-zA-Z0-9_-]{1,80}$/.test(s)) throw new SuiteError('Bad id'); return s; };

export class FileSuiteSourceStore implements SuiteSourceStore {
  constructor(private root: string) {}
  private dir(tenant: string, suiteId: string) { return path.join(this.root, safeId(tenant), safeId(suiteId)); }

  async put(tenant: string, suiteId: string, files: ArchiveFile[]) {
    const final = this.dir(tenant, suiteId);
    const tmp = `${final}.upload-${process.pid}-${Date.now()}`;
    try {
      writeFiles(tmp, files);
      rmSync(final, { recursive: true, force: true });
      cpSync(tmp, final, { recursive: true });
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }

  async copyTo(tenant: string, suiteId: string, dest: string) {
    const src = this.dir(tenant, suiteId);
    if (!existsSync(src)) return false;
    cpSync(src, dest, { recursive: true, dereference: false, verbatimSymlinks: true });
    return true;
  }

  async list(tenant: string, suiteId: string, limit = 500) {
    const src = this.dir(tenant, suiteId);
    const out: string[] = [];
    const walk = (d: string, rel: string) => {
      for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= limit) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r);
      }
    };
    if (existsSync(src)) walk(src, '');
    return out;
  }

  async delete(tenant: string, suiteId: string) { rmSync(this.dir(tenant, suiteId), { recursive: true, force: true }); }
}

// --- git --------------------------------------------------------------------------------------

export interface GitPolicy {
  /** Hosts ("host" or "host:port") that may be private or use http (a self-hosted GitLab). */
  allowedHosts?: string[];
}

/** Checks a repository URL: https only (or an allow-listed host), no credentials in it, not a private address. */
export async function checkGitUrl(raw: string, policy: GitPolicy = {}): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new SuiteError('Repository URL is not a valid URL (use the https clone address)'); }
  if (u.username || u.password) throw new SuiteError('Put the access token in the token field, not in the URL');
  const allowed = (policy.allowedHosts ?? []).map((h) => h.toLowerCase());
  const trusted = allowed.includes(u.hostname.toLowerCase()) || allowed.includes(u.host.toLowerCase());
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && trusted)) throw new SuiteError('Use the https clone address of the repository');
  if (!trusted) {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let addrs: string[];
    try { addrs = (await lookup(host, { all: true })).map((a) => a.address); } catch { throw new SuiteError(`Cannot find the host ${u.hostname}`); }
    if (addrs.some(isPrivateAddress)) throw new SuiteError(`${u.hostname} is on a private network. An administrator can allow it with SCRIPTS_GIT_ALLOWED_HOSTS.`);
  }
  return u;
}

export const GIT_REF_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/@+-]{1,200}$/;

/**
 * Shallow-clones a repository into `dest`. Credentials go in an HTTP header
 * through the environment (never the URL or the command line), and git is
 * locked down: no prompts, no submodules, no hooks, no protocol but https
 * (http for allow-listed hosts), no local config.
 */
export async function gitClone(o: { url: string; ref?: string; token?: string; dest: string; timeoutMs?: number; policy?: GitPolicy; onOutput?: (s: string) => void }): Promise<{ commit?: string }> {
  const u = await checkGitUrl(o.url, o.policy);
  if (o.ref && !GIT_REF_RE.test(o.ref)) throw new SuiteError('Branch or tag name has characters git does not allow');
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(o.dest, '..', 'home'),
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_ASKPASS: process.platform === 'win32' ? 'echo' : '/bin/true', GIT_PROTOCOL_FROM_USER: '0',
  };
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'GIT_SSL_CAINFO', 'SystemRoot']) if (process.env[k]) env[k] = process.env[k]!;
  mkdirSync(env.HOME, { recursive: true });
  // Configuration through GIT_CONFIG_* keeps the token out of argv (visible in `ps`).
  const cfg: Array<[string, string]> = [
    ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ...(u.protocol === 'http:' ? [['protocol.http.allow', 'always'] as [string, string]] : []),
    ['core.hooksPath', '/dev/null'], ['submodule.recurse', 'false'], ['http.followRedirects', 'false'], ['core.symlinks', 'false'], ['credential.helper', ''],
  ];
  if (o.token) cfg.push(['http.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${o.token}`).toString('base64')}`]);
  env.GIT_CONFIG_COUNT = String(cfg.length);
  cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });

  const run = (args: string[], cwd?: string) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), o.timeoutMs ?? 120_000);
    const on = (b: Buffer) => { const s = b.toString('utf8'); out += s; o.onOutput?.(o.token ? s.split(o.token).join('••••') : s); };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('error', (e) => { out += e.message; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
  const args = ['clone', '--depth', '1', '--no-tags', '--single-branch', '--no-recurse-submodules', ...(o.ref ? ['--branch', o.ref] : []), '--', u.toString(), o.dest];
  o.onOutput?.(`$ git clone --depth 1 ${o.ref ? `--branch ${o.ref} ` : ''}${u.toString()}\n`);
  const r = await run(args);
  if (r.code !== 0) {
    const why = /Authentication failed|could not read Username|403|401/i.test(r.out) ? 'the repository needs an access token (or the token cannot read it)'
      : /not found|Remote branch .* not found/i.test(r.out) ? 'the repository or branch was not found' : `git exited with code ${r.code}`;
    throw new SuiteError(`Could not clone the repository: ${why}`);
  }
  // Clone with core.symlinks=false writes links as plain files; make sure nothing in .git can be used later.
  try { chmodSync(o.dest, 0o755); } catch { /* fine */ }
  const head = await run(['rev-parse', 'HEAD'], o.dest);
  return head.code === 0 ? { commit: head.out.trim().slice(0, 40) } : {};
}
