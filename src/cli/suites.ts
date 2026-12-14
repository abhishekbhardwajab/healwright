import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { ConfigError } from '../ci/sources.js';
import { packTar } from '../scripts/archive.js';
import { globToRegExp } from '../scripts/glob.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv; write?: (s: string) => void }

export const SUITE_HELP = `healwright suite: script suites on a studio (existing tests in any language)

Usage:
  healwright suite list                         Suites in the workspace, with their last result
  healwright suite run <suite> [--wait] [--env NAME=value ...]
                                                Start a run (by id or exact name). With --wait, print the
                                                result and exit 0 passed, 1 failed, 2 could not run
  healwright suite run <suite> --from <folder> [run-scripts options]
                                                Run the files in a local folder with the suite's settings
                                                (same as healwright run-scripts <folder> --suite <suite>)
  healwright suite upload <suite> <folder | .zip | .tar.gz>
                                                Replace the suite's files (node_modules, .git and build
                                                output are left out)

Options:
  --server <url>       The studio (or HEALWRIGHT_URL)
  --token <token>      API token (or HEALWRIGHT_TOKEN / STUDIO_TOKEN)
  --workspace <id>     Workspace (default "default", or HEALWRIGHT_WORKSPACE)
  --timeout <minutes>  How long --wait waits (default 120)
`;

/** Never sent from a developer's folder: local secrets. */
const ENV_FILE = /^\.env(\..+)?$/;

const SKIP = new Set(['node_modules', '.git', 'target', 'build', 'dist', '.gradle', '__pycache__', '.venv', 'venv', 'bin', 'obj', 'test-results', 'allure-results', '.idea', '.vs']);

/**
 * Packs a folder into a .tar.gz, leaving out dependency and build folders,
 * links, and anything matching `exclude` ("reports", "**\/*.log").
 */
export function packFolder(dir: string, opts: { exclude?: string[]; skipEnvFiles?: boolean } = {}): Buffer {
  return collectFolder(dir, opts).archive;
}

export function collectFolder(dir: string, opts: { exclude?: string[]; skipEnvFiles?: boolean } = {}): { archive: Buffer; files: string[]; bytes: number; skipped: string[] } {
  const files: Array<{ path: string; data: Buffer; mode: number }> = [];
  const skipped: string[] = [];
  const res = (opts.exclude ?? []).map((g) => globToRegExp(g.replace(/\/+$/, '')));
  const names = new Set((opts.exclude ?? []).filter((g) => !/[/*?]/.test(g.replace(/\/+$/, ''))).map((g) => g.replace(/\/+$/, '')));
  const excluded = (r: string, name: string) => names.has(name) || res.some((re) => re.test(r));
  let total = 0;
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (excluded(r, e.name)) continue;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(path.join(d, e.name), r); continue; }
      if (!e.isFile()) continue;
      if (opts.skipEnvFiles && ENV_FILE.test(e.name)) { skipped.push(r); continue; }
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
  if (!files.length) throw new ConfigError(`${dir} has no files to send`);
  return { archive: gzipSync(packTar(files)), files: files.map((f) => f.path), bytes: total, skipped };
}

/** Options of `healwright run-scripts` (also accepted by `healwright suite run --from`). */
const RUN_OPTIONS = {
  server: { type: 'string' }, token: { type: 'string' }, workspace: { type: 'string' }, env: { type: 'string', multiple: true }, timeout: { type: 'string' },
  suite: { type: 'string' }, from: { type: 'string' }, command: { type: 'string' }, setup: { type: 'string' }, 'no-setup': { type: 'boolean' },
  file: { type: 'string' }, label: { type: 'string' }, exclude: { type: 'string', multiple: true }, config: { type: 'string' },
  notify: { type: 'boolean' }, history: { type: 'boolean' }, 'no-secrets': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' },
  detach: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const;

type Values = { server?: string; token?: string; workspace?: string };

function connect(values: Values, io: Io, cfg: ProjectConfig = {}) {
  const server = (values.server ?? io.env.HEALWRIGHT_URL ?? cfg.server ?? '').replace(/\/+$/, '');
  if (!server) throw new ConfigError('Say which studio: --server <url>, HEALWRIGHT_URL, or "server" in .healwright.json');
  const token = values.token ?? io.env.HEALWRIGHT_TOKEN ?? io.env.STUDIO_TOKEN;
  const ws = encodeURIComponent(values.workspace ?? io.env.HEALWRIGHT_WORKSPACE ?? cfg.workspace ?? 'default');
  const request = async (method: string, p: string, body?: unknown, raw?: Buffer) => {
    const res = await fetch(server + p, {
      method, headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: raw ? new Uint8Array(raw) : (body === undefined ? undefined : JSON.stringify(body)),
    }).catch((e: Error) => { throw new ConfigError(`Cannot reach ${server}: ${e.message}`); });
    return res;
  };
  const call = async <T = any>(method: string, p: string, body?: unknown, raw?: Buffer): Promise<T> => {
    const res = await request(method, p, body, raw);
    const json = await res.json().catch(() => ({})) as T & { error?: string };
    if (!res.ok) throw new ConfigError(`${res.status}: ${json.error ?? res.statusText}${res.status === 401 ? ' (set HEALWRIGHT_TOKEN to an API token from the studio)' : ''}`);
    return json;
  };
  const find = async (ref: string | undefined) => {
    const list = await call<Array<{ id: string; name: string; localRuns?: boolean }>>('GET', `/api/workspaces/${ws}/suites`);
    if (!ref) {
      if (list.length === 1) return list[0];
      throw new ConfigError(`Name the suite (--suite, or "suite" in .healwright.json). Suites: ${list.map((x) => x.name).join(', ') || 'none yet: add one on the studio\'s Scripts page'}`);
    }
    const s = list.find((x) => x.id === ref) ?? list.filter((x) => x.name === ref)[0];
    if (!s) throw new ConfigError(`No suite "${ref}" in this workspace. Suites: ${list.map((x) => x.name).join(', ') || 'none'}`);
    return s;
  };
  return { server, ws, request, call, find };
}

function parseEnv(list: string[] | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const kv of list ?? []) { const i = kv.indexOf('='); if (i < 1) throw new ConfigError(`--env wants NAME=value, got "${kv}"`); env[kv.slice(0, i)] = kv.slice(i + 1); }
  return env;
}

export async function suiteCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: { ...RUN_OPTIONS, wait: { type: 'boolean' } },
  });
  const [action, ...rest] = positionals;
  if (values.help || !action) { io.out(SUITE_HELP); return values.help ? 0 : 2; }
  if (action === 'run' && values.from !== undefined) return runLocal(values.from, { ...values, suite: values.suite ?? rest[0] }, io);
  const { ws, call, find } = connect(values, io);

  if (action === 'list') {
    const list = await call<any[]>('GET', `/api/workspaces/${ws}/suites`);
    for (const s of list) io.out(`${s.id}\t${s.name}\t${s.lastRun ? `${s.lastRun.status} ${new Date(s.lastRun.at).toISOString()}` : 'never run'}\t${s.schedules.filter((x: any) => x.enabled).map((x: any) => `${x.cron} ${x.timezone}`).join('; ') || 'no schedule'}`);
    io.out(`${list.length} suite(s)`);
    return 0;
  }
  if (action === 'upload') {
    if (!rest[0]) throw new ConfigError('Name the suite (its id or exact name)');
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
    if (!rest[0]) throw new ConfigError('Name the suite (its id or exact name)');
    const s = await find(rest[0]);
    const env = parseEnv(values.env);
    const run = await call<{ id: string }>('POST', `/api/workspaces/${ws}/suites/${s.id}/runs`, { env });
    io.out(`Started ${s.name}: run ${run.id}`);
    if (!values.wait) return 0;
    const deadline = Date.now() + (Number(values.timeout ?? 120) || 120) * 60_000;
    let last = '';
    for (;;) {
      const r = await call<any>('GET', `/api/workspaces/${ws}/script-runs/${run.id}`);
      if (r.status !== last) { io.err(`… ${r.status}`); last = r.status; }
      if (!['queued', 'running'].includes(r.status)) return summary(r, s.name, io);
      if (Date.now() > deadline) { io.err('Gave up waiting (the run goes on in the studio)'); return 2; }
      await new Promise((res) => setTimeout(res, 2000));
    }
  }
  throw new ConfigError(`Unknown action "${action}". ${SUITE_HELP}`);
}

function summary(r: any, name: string, io: Io): number {
  const t = r.totals ?? {};
  io.out(`${String(r.status).toUpperCase()}: ${name}${t.total ? ` (${t.passed + t.flaky}/${t.total - t.skipped} passed${t.skipped ? `, ${t.skipped} skipped` : ''})` : ''}${r.reason ? ` · ${r.reason}` : ''}`);
  for (const f of (r.tests ?? []).filter((x: any) => x.outcome === 'failed').slice(0, 20)) io.out(`  ✗ ${f.id}${f.error ? `: ${String(f.error).split('\n')[0].slice(0, 200)}` : ''}`);
  return r.status === 'passed' ? 0 : r.status === 'failed' ? 1 : 2;
}

// --- healwright run-scripts: the files open in your IDE, run on the studio ---------------------

export const RUN_SCRIPTS_HELP = `healwright run-scripts: run the test scripts in a local folder (the project open in your IDE)
on a healwright studio, with a script suite's settings, and see the output here as it runs

Usage:
  healwright run-scripts [folder] [options]       folder defaults to the one holding .healwright.json, else here

The suite's runtime, image, setup, result files, variables and time limit are used. Its own
files are left alone: this run gets a copy of your folder (node_modules, .git, build output and
.env files are not sent). Exit code: 0 passed, 1 failed, 2 could not run.

Options:
  --suite <name|id>       The suite whose settings to use (or "suite" in .healwright.json;
                          optional when the workspace has one suite)
  --command <cmd>         Run this instead of the suite's command
  --file <path>           Run one test file: fills {file} in --command or "fileCommand",
                          and HEALWRIGHT_FILE, with its path inside the folder
  --setup <cmd>           Setup instead of the suite's;  --no-setup  skip setup
  --env NAME=value        Extra variables (repeat)
  --label <text>          Shown on the run in the studio (default: folder name and git branch)
  --exclude <pattern>     Leave out more files ("reports", "**/*.mp4"; repeat)
  --history               Put the results in run history (dashboard, flaky ranking). Off by default
  --notify                Send the results to the suite's Slack/Teams/email destinations. Off by default
  --no-secrets            Do not give the run the suite's secrets (only owners' runs get them anyway)
  --detach                Start the run and exit without waiting
  --dry-run               List what would be sent and stop
  -q, --quiet             Do not stream the output, print only the result
  --config <file>         Settings file (default: .healwright.json in the folder or a parent)
  --server <url>          The studio (or HEALWRIGHT_URL, or "server" in .healwright.json)
  --token <token>         API token (or HEALWRIGHT_TOKEN). Keep it out of .healwright.json
  --workspace <id>        Workspace (default "default", or HEALWRIGHT_WORKSPACE)
  --timeout <minutes>     How long to wait (default 120)

.healwright.json (commit it with the tests; no secrets in it):
  { "server": "https://healwright.example.com", "workspace": "shop", "suite": "Checkout tests",
    "fileCommand": "python -m pytest {file} --junitxml=results/junit.xml", "exclude": ["reports"] }
`;

export interface ProjectConfig {
  server?: string;
  workspace?: string;
  suite?: string;
  command?: string;
  fileCommand?: string;
  setup?: string;
  label?: string;
  exclude?: string[];
  env?: Record<string, string>;
  history?: boolean;
  notify?: boolean;
}

export const CONFIG_FILE = '.healwright.json';

/** Finds .healwright.json in `start` or a parent folder. */
export function findConfig(start: string): string | undefined {
  let d = path.resolve(start);
  for (;;) {
    const f = path.join(d, CONFIG_FILE);
    if (existsSync(f) && statSync(f).isFile()) return f;
    const up = path.dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

export function readConfig(file: string, warn: (s: string) => void): ProjectConfig {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`${file}: not valid JSON (${(e as Error).message})`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${file}: expected an object`);
  if ('token' in raw) warn(`${file} has a "token": it is ignored. Use HEALWRIGHT_TOKEN instead and remove it from the file.`);
  const strOf = (k: string) => { const v = raw[k]; if (v === undefined) return undefined; if (typeof v !== 'string') throw new ConfigError(`${file}: "${k}" must be text`); return v; };
  const exclude = raw.exclude;
  if (exclude !== undefined && (!Array.isArray(exclude) || exclude.some((x) => typeof x !== 'string'))) throw new ConfigError(`${file}: "exclude" must be a list of patterns`);
  const env = raw.env;
  if (env !== undefined && (typeof env !== 'object' || Array.isArray(env) || Object.values(env as object).some((x) => typeof x !== 'string'))) throw new ConfigError(`${file}: "env" must be an object of NAME: "value"`);
  return {
    server: strOf('server'), workspace: strOf('workspace'), suite: strOf('suite'), command: strOf('command'), fileCommand: strOf('fileCommand'),
    setup: strOf('setup'), label: strOf('label'), exclude: exclude as string[] | undefined, env: env as Record<string, string> | undefined,
    history: raw.history === true, notify: raw.notify === true,
  };
}

/** "feature/login" from .git/HEAD, without running git. */
function gitBranch(dir: string): string | undefined {
  let d = path.resolve(dir);
  for (let i = 0; i < 20; i++) {
    const head = path.join(d, '.git', 'HEAD');
    if (existsSync(head)) {
      try { const m = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(head, 'utf8')); return m?.[1]?.trim(); } catch { return undefined; }
    }
    const up = path.dirname(d);
    if (up === d) return undefined;
    d = up;
  }
  return undefined;
}

/** A path inside the folder, safe to put in a shell command. */
function filePath(root: string, cwd: string, file: string): string {
  const full = path.resolve(cwd, file);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new ConfigError(`${file} is not inside ${root}`);
  const posix = rel.split(path.sep).join('/');
  if (!/^[\w./@+ -]+$/.test(posix)) throw new ConfigError(`--file: "${posix}" has characters that are not safe in a command; rename it or use --command`);
  return posix;
}

export async function runScriptsCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: RUN_OPTIONS });
  if (values.help) { io.out(RUN_SCRIPTS_HELP); return 0; }
  if (positionals.length > 1) throw new ConfigError(`Give one folder (got ${positionals.join(', ')}). ${'Use --file to run one test file.'}`);
  return runLocal(positionals[0] ?? values.from, values, io);
}

type RunValues = { [K in keyof typeof RUN_OPTIONS]?: (typeof RUN_OPTIONS)[K] extends { multiple: true } ? string[] : (typeof RUN_OPTIONS)[K] extends { type: 'boolean' } ? boolean : string };

async function runLocal(folderArg: string | undefined, values: RunValues, io: Io): Promise<number> {
  const configFile = values.config ? path.resolve(io.cwd, values.config) : findConfig(folderArg ? path.resolve(io.cwd, folderArg) : io.cwd);
  if (values.config && !existsSync(configFile!)) throw new ConfigError(`No settings file at ${configFile}`);
  const cfg = configFile ? readConfig(configFile, io.err) : {};
  const root = folderArg ? path.resolve(io.cwd, folderArg) : configFile ? path.dirname(configFile) : io.cwd;
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new ConfigError(`${root} is not a folder`);

  let command = values.command ?? cfg.command;
  let fileRel: string | undefined;
  if (values.file) {
    fileRel = filePath(root, io.cwd, values.file);
    const tmpl = values.command ?? cfg.fileCommand;
    if (!tmpl) throw new ConfigError('--file needs a command with {file} in it: --command "... {file} ..." or "fileCommand" in .healwright.json');
    if (!tmpl.includes('{file}')) throw new ConfigError('The command for --file must contain {file}, where the file path goes');
    const quoted = /\s/.test(fileRel) ? `"${fileRel}"` : fileRel;
    command = tmpl.split('{file}').join(quoted);
  }
  const setup = values['no-setup'] ? '' : (values.setup ?? cfg.setup);
  const env = { ...(cfg.env ?? {}), ...parseEnv(values.env), ...(fileRel ? { HEALWRIGHT_FILE: fileRel } : {}) };
  const branch = gitBranch(root);
  const label = (values.label ?? cfg.label ?? `${path.basename(root)}${branch ? ` on ${branch}` : ''}`).slice(0, 120);
  const pack = collectFolder(root, { exclude: [...(cfg.exclude ?? []), ...(values.exclude ?? [])], skipEnvFiles: true });
  const mb = (n: number) => (n / 1048576).toFixed(n < 1048576 ? 2 : 1);
  if (pack.skipped.length) io.err(`Not sending ${pack.skipped.join(', ')} (local secrets). Put variables the tests need on the suite.`);

  if (values['dry-run']) {
    for (const f of pack.files) io.out(f);
    io.out(`${pack.files.length} file(s), ${mb(pack.bytes)} MB (${mb(pack.archive.length)} MB packed) from ${root}`);
    if (command) io.out(`command: ${command}`);
    if (setup !== undefined) io.out(`setup: ${setup || '(none)'}`);
    return 0;
  }

  const { ws, server, request, call, find } = connect(values, io, cfg);
  const s = await find(values.suite ?? cfg.suite);
  if (s.localRuns === false) throw new ConfigError(`The owner of "${s.name}" has turned off runs from local files for it`);
  const q = new URLSearchParams({ name: `${path.basename(root).replace(/[^\w.-]/g, '_') || 'local'}.tar.gz`, label });
  if (command) q.set('command', command);
  if (setup !== undefined) q.set('setup', setup);
  for (const [k, v] of Object.entries(env)) q.append('env', `${k}=${v}`);
  if (values.history ?? cfg.history) q.set('history', '1');
  if (values.notify ?? cfg.notify) q.set('notify', '1');
  if (values['no-secrets']) q.set('secrets', '0');
  io.err(`Sending ${pack.files.length} file(s) (${mb(pack.archive.length)} MB) from ${root} to ${server}, suite "${s.name}"…`);
  const run = await call<any>('POST', `/api/workspaces/${ws}/suites/${s.id}/local-runs?${q}`, undefined, pack.archive);
  const link = `${server}/#/scripts?run=${encodeURIComponent(run.id)}`;
  io.err(`Run ${run.id} queued · ${link}`);
  if (values.detach) { io.out(run.id); return 0; }

  // Ctrl+C in the terminal (or the IDE's stop button) cancels the run on the studio too.
  let interrupted = false;
  const onInt = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    io.err('\nCancelling the run… (Ctrl+C again to stop waiting)');
    void call('POST', `/api/workspaces/${ws}/script-runs/${run.id}/cancel`).catch(() => {});
  };
  process.on('SIGINT', onInt);
  const write = io.write ?? ((t: string) => { for (const line of t.replace(/\n$/, '').split('\n')) io.out(line); });
  try {
    const deadline = Date.now() + (Number(values.timeout ?? 120) || 120) * 60_000;
    let offset = 0, last = '', pending = '';
    for (;;) {
      if (!values.quiet) {
        // Follow the log: only bytes written since the last read.
        const res = await request('GET', `/api/workspaces/${ws}/script-runs/${run.id}/log?offset=${offset}`);
        if (res.ok) {
          const text = await res.text();
          offset = Number(res.headers.get('x-log-size') ?? offset + Buffer.byteLength(text)) || offset;
          // Print whole lines only, so output from the studio reads the same as in a local terminal.
          const all = pending + text;
          const cut = all.lastIndexOf('\n');
          if (cut >= 0) { write(all.slice(0, cut + 1)); pending = all.slice(cut + 1); } else pending = all;
        }
      }
      const r = await call<any>('GET', `/api/workspaces/${ws}/script-runs/${run.id}`);
      if (r.status !== last && values.quiet) io.err(`… ${r.status}`);
      last = r.status;
      if (!['queued', 'running'].includes(r.status)) {
        if (!values.quiet) {
          // The rest of the log, written between the last read and the end.
          for (let i = 0; i < 50; i++) {
            const res = await request('GET', `/api/workspaces/${ws}/script-runs/${run.id}/log?offset=${offset}`);
            if (!res.ok) break;
            const text = await res.text();
            if (!text) break;
            offset = Number(res.headers.get('x-log-size') ?? offset + Buffer.byteLength(text)) || offset;
            pending += text;
          }
          if (pending) write(pending.endsWith('\n') ? pending : `${pending}\n`);
        }
        const code = summary(r, s.name, io);
        if (r.notified?.length) io.out(`Sent to ${r.notified.length} destination(s)${r.notified.some((n: any) => !n.ok) ? ' (some failed: see the studio)' : ''}`);
        io.out(`Details: ${link}`);
        return code;
      }
      if (Date.now() > deadline) { io.err(`Gave up waiting (the run goes on in the studio: ${link})`); return 2; }
      await new Promise((res) => setTimeout(res, 1000));
    }
  } finally { process.off('SIGINT', onInt); }
}
