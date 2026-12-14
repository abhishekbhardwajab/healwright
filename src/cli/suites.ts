import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { ConfigError } from '../ci/sources.js';
import { packTar } from '../scripts/archive.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv }

export const SUITE_HELP = `healwright suite: script suites on a studio (existing tests in any language)

Usage:
  healwright suite list                         Suites in the workspace, with their last result
  healwright suite run <suite> [--wait] [--env NAME=value ...]
                                                Start a run (by id or exact name). With --wait, print the
                                                result and exit 0 passed, 1 failed, 2 could not run
  healwright suite upload <suite> <folder | .zip | .tar.gz>
                                                Replace the suite's files (node_modules, .git and build
                                                output are left out)

Options:
  --server <url>       The studio (or HEALWRIGHT_URL)
  --token <token>      API token (or HEALWRIGHT_TOKEN / STUDIO_TOKEN)
  --workspace <id>     Workspace (default "default", or HEALWRIGHT_WORKSPACE)
  --timeout <minutes>  How long --wait waits (default 120)
`;

const SKIP = new Set(['node_modules', '.git', 'target', 'build', 'dist', '.gradle', '__pycache__', '.venv', 'venv', 'bin', 'obj', 'test-results', 'allure-results', '.idea', '.vs']);

/** Packs a folder into a .tar.gz, leaving out dependency and build folders. */
export function packFolder(dir: string): Buffer {
  const files: Array<{ path: string; data: Buffer; mode: number }> = [];
  let total = 0;
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(path.join(d, e.name), r); continue; }
      if (!e.isFile()) continue;
      const full = path.join(d, e.name);
      const st = statSync(full);
      total += st.size;
      if (total > 300 * 1024 * 1024) throw new ConfigError('The folder is larger than 300 MB without node_modules/build output; leave out videos and reports');
      // Long paths: ustar keeps 100 characters in the name field.
      if (Buffer.byteLength(r) > 100) throw new ConfigError(`Path too long for upload: ${r}. Upload a .zip instead.`);
      files.push({ path: r, data: readFileSync(full), mode: st.mode & 0o777 });
    }
  };
  walk(dir, '');
  if (!files.length) throw new ConfigError(`${dir} has no files`);
  return gzipSync(packTar(files));
}

export async function suiteCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: { server: { type: 'string' }, token: { type: 'string' }, workspace: { type: 'string' }, wait: { type: 'boolean' }, env: { type: 'string', multiple: true }, timeout: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  const [action, ...rest] = positionals;
  if (values.help || !action) { io.out(SUITE_HELP); return values.help ? 0 : 2; }
  const server = (values.server ?? io.env.HEALWRIGHT_URL ?? '').replace(/\/+$/, '');
  if (!server) throw new ConfigError('Say which studio: --server <url> (or HEALWRIGHT_URL)');
  const token = values.token ?? io.env.HEALWRIGHT_TOKEN ?? io.env.STUDIO_TOKEN;
  const ws = encodeURIComponent(values.workspace ?? io.env.HEALWRIGHT_WORKSPACE ?? 'default');
  const call = async <T = any>(method: string, p: string, body?: unknown, raw?: Buffer): Promise<T> => {
    const res = await fetch(server + p, {
      method, headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: raw ? new Uint8Array(raw) : (body === undefined ? undefined : JSON.stringify(body)),
    }).catch((e: Error) => { throw new ConfigError(`Cannot reach ${server}: ${e.message}`); });
    const json = await res.json().catch(() => ({})) as T & { error?: string };
    if (!res.ok) throw new ConfigError(`${res.status}: ${json.error ?? res.statusText}`);
    return json;
  };
  const find = async (ref: string | undefined) => {
    if (!ref) throw new ConfigError('Name the suite (its id or exact name)');
    const list = await call<Array<{ id: string; name: string }>>('GET', `/api/workspaces/${ws}/suites`);
    const s = list.find((x) => x.id === ref) ?? list.filter((x) => x.name === ref)[0];
    if (!s) throw new ConfigError(`No suite "${ref}" in this workspace. Suites: ${list.map((x) => x.name).join(', ') || 'none'}`);
    return s;
  };

  if (action === 'list') {
    const list = await call<any[]>('GET', `/api/workspaces/${ws}/suites`);
    for (const s of list) io.out(`${s.id}\t${s.name}\t${s.lastRun ? `${s.lastRun.status} ${new Date(s.lastRun.at).toISOString()}` : 'never run'}\t${s.schedules.filter((x: any) => x.enabled).map((x: any) => `${x.cron} ${x.timezone}`).join('; ') || 'no schedule'}`);
    io.out(`${list.length} suite(s)`);
    return 0;
  }
  if (action === 'upload') {
    const s = await find(rest[0]);
    const target = rest[1];
    if (!target) throw new ConfigError('Give the folder or archive to upload');
    const full = path.resolve(io.cwd, target);
    const isDir = statSync(full).isDirectory();
    const body = isDir ? packFolder(full) : readFileSync(full);
    const name = isDir ? `${path.basename(full)}.tar.gz` : path.basename(full);
    const r = await call<{ files: string[]; source: { files: number } }>('PUT', `/api/workspaces/${ws}/suites/${s.id}/files?name=${encodeURIComponent(name)}`, undefined, body);
    io.out(`Uploaded ${r.source.files} file(s) to "${s.name}"`);
    return 0;
  }
  if (action === 'run') {
    const s = await find(rest[0]);
    const env: Record<string, string> = {};
    for (const kv of values.env ?? []) { const i = kv.indexOf('='); if (i < 1) throw new ConfigError(`--env wants NAME=value, got "${kv}"`); env[kv.slice(0, i)] = kv.slice(i + 1); }
    const run = await call<{ id: string }>('POST', `/api/workspaces/${ws}/suites/${s.id}/runs`, { env });
    io.out(`Started ${s.name}: run ${run.id}`);
    if (!values.wait) return 0;
    const deadline = Date.now() + (Number(values.timeout ?? 120) || 120) * 60_000;
    let last = '';
    for (;;) {
      const r = await call<any>('GET', `/api/workspaces/${ws}/script-runs/${run.id}`);
      if (r.status !== last) { io.err(`… ${r.status}`); last = r.status; }
      if (!['queued', 'running'].includes(r.status)) {
        const t = r.totals ?? {};
        io.out(`${r.status.toUpperCase()}: ${s.name}${t.total ? ` (${t.passed + t.flaky}/${t.total - t.skipped} passed${t.skipped ? `, ${t.skipped} skipped` : ''})` : ''}${r.reason ? ` · ${r.reason}` : ''}`);
        for (const f of (r.tests ?? []).filter((x: any) => x.outcome === 'failed').slice(0, 20)) io.out(`  ✗ ${f.id}${f.error ? `: ${String(f.error).split('\n')[0].slice(0, 200)}` : ''}`);
        return r.status === 'passed' ? 0 : r.status === 'failed' ? 1 : 2;
      }
      if (Date.now() > deadline) { io.err('Gave up waiting (the run goes on in the studio)'); return 2; }
      await new Promise((res) => setTimeout(res, 2000));
    }
  }
  throw new ConfigError(`Unknown action "${action}". ${SUITE_HELP}`);
}
