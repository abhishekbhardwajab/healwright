import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, constants as fsc, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Where suite commands run. Two executors ship:
 *
 *   docker  (recommended, and the only one for shared studios) each run in a
 *           fresh container: no capabilities, no new privileges, read-only
 *           root, memory/CPU/process limits, only the run's work folder
 *           mounted, optional network isolation.
 *   local   a child process on the studio's own machine with a scrubbed
 *           environment, its own process group, its own HOME and temp
 *           folder. For a single person on their own machine, where the
 *           scripts are theirs anyway.
 *
 * A hosted deployment plugs in its own (a Kubernetes Job, an ECS task, a
 * Firecracker VM) behind the same interface.
 */

export interface ExecRequest {
  runId: string;
  /** Host folder holding the suite's files; the command runs here. */
  workDir: string;
  setup?: string;
  command: string;
  /** Everything the run sees in its environment (already scrubbed and merged). */
  env: Record<string, string>;
  /** Setup and command together. */
  timeoutMs: number;
  /** Container image (docker). */
  image?: string;
  onOutput: (chunk: string) => void;
  signal: AbortSignal;
}

export interface ExecResult {
  /** Exit code of the phase that ended the run; null when killed. */
  exitCode: number | null;
  /** Which phase ended the run. */
  phase: 'setup' | 'command';
  timedOut: boolean;
  cancelled: boolean;
  /** The executor could not start at all (docker missing, image not found). */
  startError?: string;
}

export interface ScriptExecutor {
  readonly id: string;
  /** One line for the UI ("Docker, 2 GB memory, 2 CPUs, network: bridge"). */
  describe(): string;
  run(req: ExecRequest): Promise<ExecResult>;
}

/** Environment variables of the studio itself that a run must never see. */
const HOST_VARS_KEPT = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'JAVA_HOME', 'MAVEN_HOME', 'GRADLE_HOME', 'DOTNET_ROOT', 'PLAYWRIGHT_BROWSERS_PATH', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'DISPLAY'];

/** The base environment for the local executor: a short allow-list of the host's, nothing else (no DATA_KEY, API keys, cloud credentials). */
export function hostBaseEnv(workDir: string, extraKeep: string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of [...HOST_VARS_KEPT, ...extraKeep]) { const v = process.env[k]; if (v !== undefined) env[k] = v; }
  const home = path.join(workDir, '..', 'home');
  const tmp = path.join(workDir, '..', 'tmp');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  Object.assign(env, { HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  return env;
}

function killTree(child: ChildProcess) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}

function runShell(cmd: string, cwd: string, env: Record<string, string>, onOutput: (s: string) => void, deadline: number, signal: AbortSignal): Promise<{ code: number | null; timedOut: boolean; cancelled: boolean }> {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const child = win
      // Same form as Node's own `shell: true`: /s strips exactly the outer quotes we add, so a command
      // that itself starts with a quoted path ("C:\Program Files\...\mvn.cmd" test) reaches cmd intact.
      ? spawn(env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], { cwd, env, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('/bin/sh', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false, cancelled = false;
    const left = Math.max(0, deadline - Date.now());
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, left);
    const onAbort = () => { cancelled = true; killTree(child); };
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (b: Buffer) => onOutput(b.toString('utf8')));
    child.stderr?.on('data', (b: Buffer) => onOutput(b.toString('utf8')));
    const done = (code: number | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      // Background processes the command left behind go too.
      if (!win && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* none left */ } }
      resolve({ code, timedOut, cancelled });
    };
    child.on('error', (e) => { onOutput(`\n[healwright] could not start the command: ${e.message}\n`); done(127); });
    child.on('close', (code) => done(timedOut || cancelled ? null : code));
  });
}

export class LocalProcessExecutor implements ScriptExecutor {
  readonly id = 'local';
  describe() { return 'Local process on the studio machine (no container isolation)'; }

  async run(req: ExecRequest): Promise<ExecResult> {
    const deadline = Date.now() + req.timeoutMs;
    if (req.setup?.trim()) {
      req.onOutput(`$ ${req.setup}\n`);
      const s = await runShell(req.setup, req.workDir, req.env, req.onOutput, deadline, req.signal);
      if (s.timedOut || s.cancelled || s.code !== 0) return { exitCode: s.code, phase: 'setup', timedOut: s.timedOut, cancelled: s.cancelled };
    }
    req.onOutput(`$ ${req.command}\n`);
    const r = await runShell(req.command, req.workDir, req.env, req.onOutput, deadline, req.signal);
    return { exitCode: r.code, phase: 'command', timedOut: r.timedOut, cancelled: r.cancelled };
  }
}

export interface DockerExecutorOptions {
  /** docker CLI (or podman). Default "docker". */
  bin?: string;
  /** Default 2g. */
  memory?: string;
  /** Default 2. */
  cpus?: string;
  /** Default 1024. */
  pidsLimit?: number;
  /** Docker network: "bridge" (default, internet access), "none", "host", or a named network. */
  network?: string;
  /** Extra `--add-host` entries, e.g. host.docker.internal:host-gateway so runs can reach the grid. */
  addHosts?: string[];
  /** Run as this uid:gid inside the container. Default: the image's user. */
  user?: string;
  /** Size of the writable /tmp. Default 1g. */
  tmpSize?: string;
  /** Mount the root filesystem read-only (default false: many images install packages at setup time). */
  readOnlyRoot?: boolean;
}

/** Wrapper that runs setup then the command inside the container and records which phase ended the run. */
const WRAPPER = `#!/bin/sh
# The run's variables come in a file, never through the docker command's own environment
# (there, a variable like LD_PRELOAD or DOCKER_HOST would act on the host).
if [ -f /work/.healwright/env ]; then
  set -a
  . /work/.healwright/env
  set +a
  rm -f /work/.healwright/env
fi
if [ -n "$HW_SETUP" ]; then
  printf '$ %s\\n' "$HW_SETUP"
  sh -c "$HW_SETUP"
  code=$?
  if [ $code -ne 0 ]; then echo setup > /work/.healwright/phase; exit $code; fi
fi
echo command > /work/.healwright/phase
printf '$ %s\\n' "$HW_COMMAND"
exec sh -c "$HW_COMMAND"
`;

/** Host settings the docker CLI itself may need (where the daemon is, its TLS files and config). */
const DOCKER_CLI_VARS = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'HOME', 'XDG_RUNTIME_DIR'];

/** Variables as a POSIX shell file (`NAME='value'`), read by the container's wrapper and then deleted. */
export function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}='${String(v).replace(/\0/g, '').replace(/'/g, `'\\''`)}'\n`)
    .join('');
}

export class DockerExecutor implements ScriptExecutor {
  readonly id = 'docker';
  constructor(private o: DockerExecutorOptions = {}) {}

  describe() {
    return `Docker container per run (${this.o.memory ?? '2g'} memory, ${this.o.cpus ?? '2'} CPUs, network: ${this.o.network ?? 'bridge'})`;
  }

  /**
   * The `docker run` arguments. Values of variables are never on the command line, and never in the
   * docker CLI's own environment either: they go in a file the container reads (see `envFile`).
   */
  args(req: ExecRequest, name: string): string[] {
    const a = [
      'run', '--rm', '--name', name, '--init',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', this.o.memory ?? '2g', '--memory-swap', this.o.memory ?? '2g',
      '--cpus', this.o.cpus ?? '2', '--pids-limit', String(this.o.pidsLimit ?? 1024),
      '--network', this.o.network ?? 'bridge',
      '--tmpfs', `/tmp:rw,exec,size=${this.o.tmpSize ?? '1g'}`,
      '-v', `${req.workDir}:/work:rw`, '-w', '/work',
      '--label', 'healwright.run=' + req.runId,
    ];
    if (this.o.readOnlyRoot) a.push('--read-only');
    if (this.o.user) a.push('--user', this.o.user);
    for (const h of this.o.addHosts ?? []) a.push('--add-host', h);
    a.push('-e', 'HW_SETUP', '-e', 'HW_COMMAND', '--entrypoint', '/bin/sh', req.image ?? 'ubuntu:24.04', '/work/.healwright/run.sh');
    return a;
  }

  async run(req: ExecRequest): Promise<ExecResult> {
    const bin = this.o.bin ?? 'docker';
    const meta = path.join(req.workDir, '.healwright');
    mkdirSync(meta, { recursive: true });
    writeFileSync(path.join(meta, 'run.sh'), WRAPPER);
    chmodSync(path.join(meta, 'run.sh'), 0o755);
    writeFileSync(path.join(meta, 'env'), envFile(req.env), { mode: 0o644 });
    // The container may run as another user: let it write results into the work folder.
    try { chmodSync(req.workDir, 0o777); chmodSync(meta, 0o777); } catch { /* best effort */ }
    const name = `healwright-${req.runId.replace(/[^a-zA-Z0-9_.-]/g, '')}`.slice(0, 60);
    // Only the server's own settings reach the docker CLI. Suite and run variables do not: LD_PRELOAD,
    // PATH or DOCKER_HOST there would run code on the host or send the run (and its secrets) elsewhere.
    const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HW_SETUP: req.setup ?? '', HW_COMMAND: req.command };
    for (const k of DOCKER_CLI_VARS) { const v = process.env[k]; if (v !== undefined) env[k] = v; }
    return new Promise((resolve) => {
      const child = spawn(bin, this.args(req, name), { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let timedOut = false, cancelled = false, startError: string | undefined;
      const stop = () => { spawn(bin, ['rm', '-f', name], { stdio: 'ignore', env }).on('error', () => {}); };
      const timer = setTimeout(() => { timedOut = true; stop(); }, req.timeoutMs);
      const onAbort = () => { cancelled = true; stop(); };
      req.signal.addEventListener('abort', onAbort, { once: true });
      let stderrHead = '';
      child.stdout.on('data', (b: Buffer) => req.onOutput(b.toString('utf8')));
      child.stderr.on('data', (b: Buffer) => { const s = b.toString('utf8'); if (stderrHead.length < 2000) stderrHead += s; req.onOutput(s); });
      child.on('error', (e) => { startError = `Could not run ${bin}: ${e.message}. Is Docker installed and running?`; });
      child.on('close', (code) => {
        clearTimeout(timer);
        req.signal.removeEventListener('abort', onAbort);
        let phase: 'setup' | 'command' = 'setup';
        try {
          // Written inside the container: the run's code can replace it with a link (to /dev/zero, a host file…).
          const fd = openSync(path.join(meta, 'phase'), fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
          try {
            const buf = Buffer.alloc(32);
            if (fstatSync(fd).isFile()) phase = buf.subarray(0, readSync(fd, buf, 0, 32, 0)).toString('utf8').trim() === 'command' ? 'command' : 'setup';
          } finally { closeSync(fd); }
        } catch { /* never got to the wrapper */ }
        // 125: docker itself failed (bad image, daemon down) before the container ran.
        if (!startError && code === 125 && phase === 'setup') startError = `Docker could not start the container: ${stderrHead.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`;
        resolve({ exitCode: timedOut || cancelled ? null : code, phase, timedOut, cancelled, ...(startError ? { startError } : {}) });
      });
    });
  }
}
