/**
 * Starts healwright for people who do not use a terminal: start-windows.cmd
 * and start-mac.command run this when double-clicked. The first time it also
 * downloads what healwright needs; after that it starts, waits until the
 * studio answers and opens it in the browser.
 *
 * Plain JavaScript with no dependencies: it runs before anything is installed.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAMP = 'node_modules/.healwright-setup';

const lockHash = (root) => createHash('sha256').update(readFileSync(path.join(root, 'package-lock.json'))).digest('hex');
const newest = (dir) => readdirSync(dir, { withFileTypes: true }).reduce((t, e) => (e.name === 'dist' || e.name === 'node_modules' ? t : Math.max(t, e.isDirectory() ? newest(path.join(dir, e.name)) : statSync(path.join(dir, e.name)).mtimeMs)), 0);

/** What still has to be done before healwright can start: after the first time, normally nothing. */
export function setupNeeded(root) {
  const stamp = path.join(root, STAMP);
  const page = path.join(root, 'web/dist/index.html');
  const install = !existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== lockHash(root);
  const build = install || !existsSync(page) || Math.max(newest(path.join(root, 'web')), newest(path.join(root, 'src'))) > statSync(page).mtimeMs;
  return { install, build };
}

/** Is that address a healwright studio (and not some other program)? */
export async function studioAnswers(url) {
  try {
    const r = await fetch(`${url}/api/auth/me`, { signal: AbortSignal.timeout(2000) });
    return typeof (await r.json()).mode === 'string';
  } catch { return false; }
}

function run(title, command) {
  console.log(`\n${title}`);
  // Fixed commands; npm and npx are .cmd files on Windows, which need the shell.
  const r = spawnSync(command, { cwd: ROOT, stdio: 'inherit', shell: true });
  if (r.status !== 0) throw new Error('That did not work. Check the internet connection and start again. If it keeps failing, send the text above to the person who gave you healwright.');
}

function openBrowser(url) {
  if (process.env.HEALWRIGHT_NO_OPEN) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: true }).on('error', () => {}).unref();
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error(`This computer has an old version of Node.js (${process.versions.node}). Install the current one from https://nodejs.org and start again.`);
  const port = Number(process.env.PORT ?? 3000);
  const url = `http://localhost:${port}`;
  if (await studioAnswers(url)) {
    console.log(`healwright is already running. Opening ${url}`);
    return openBrowser(url);
  }
  const need = setupNeeded(ROOT);
  if (need.install) {
    console.log('Getting healwright ready. This happens once and takes 5 to 10 minutes.');
    run('1 of 3: downloading what healwright needs', 'npm ci');
    run('2 of 3: downloading a browser for the checks', 'npx playwright install chromium');
  }
  if (need.build) run(need.install ? '3 of 3: preparing the screens' : 'Preparing the screens (healwright was updated)', 'npm run build');
  if (need.install) writeFileSync(path.join(ROOT, STAMP), lockHash(ROOT));

  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), 'src/server/index.ts'], { cwd: ROOT, stdio: 'inherit' });
  let ended = false;
  child.on('exit', (code) => { ended = true; process.exitCode = code ?? 0; });
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  for (let i = 0; i < 120 && !ended; i++) {
    if (await studioAnswers(url)) {
      console.log(`\nhealwright is running: ${url}\nLeave this window open while you use it. Closing it stops healwright.`);
      return openBrowser(url);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (ended) throw new Error(`healwright stopped right away. If the text above mentions EADDRINUSE, another program uses port ${port}: close it, or restart the computer.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
}
