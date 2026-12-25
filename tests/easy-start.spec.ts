/** Double-click start: sets up only when needed, starts, and finds a studio that is already running. */
import { test, expect } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { ROOT, TMP } from './helpers.js';
// @ts-expect-error plain JavaScript, so it runs before anything is installed
import { setupNeeded, studioAnswers } from '../scripts/easy-start.mjs';

test('sets up the first time, after an update, and not in between', () => {
  const dir = path.join(TMP, 'easy-start');
  rmSync(dir, { recursive: true, force: true });
  for (const d of ['web/dist', 'web/src', 'src', 'node_modules']) mkdirSync(path.join(dir, d), { recursive: true });
  writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  writeFileSync(path.join(dir, 'src/a.ts'), '');
  expect(setupNeeded(dir)).toEqual({ install: true, build: true });
  writeFileSync(path.join(dir, 'node_modules/.healwright-setup'), createHash('sha256').update('{}').digest('hex'));
  writeFileSync(path.join(dir, 'web/dist/index.html'), '');
  utimesSync(path.join(dir, 'src/a.ts'), new Date(0), new Date(0));
  expect(setupNeeded(dir)).toEqual({ install: false, build: false });
  utimesSync(path.join(dir, 'src/a.ts'), new Date(), new Date(Date.now() + 60_000));
  expect(setupNeeded(dir)).toEqual({ install: false, build: true });
  writeFileSync(path.join(dir, 'package-lock.json'), '{"new":1}');
  expect(setupNeeded(dir)).toEqual({ install: true, build: true });
});

test('starts the studio, says where it is, and a second start only opens it', async () => {
  // A copy of the launcher with everything else linked in, so the test never touches this checkout's own setup.
  const probe = http.createServer((_q, r) => r.end('not healwright'));
  await new Promise<void>((r) => probe.listen(0, r));
  const port = (probe.address() as AddressInfo).port;
  expect(await studioAnswers(`http://localhost:${port}`)).toBe(false);
  await new Promise((r) => probe.close(r));

  const env = { ...process.env, PORT: String(port), DATA_DIR: path.join(TMP, 'easy-start-data'), HEALWRIGHT_NO_OPEN: '1' };
  const dir = path.join(TMP, 'easy-start-run');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  cpSync(path.join(ROOT, 'scripts/easy-start.mjs'), path.join(dir, 'scripts/easy-start.mjs'));
  // The studio itself is stood in for by a tiny one: starting the real one is covered everywhere else.
  mkdirSync(path.join(dir, 'node_modules/tsx/dist'), { recursive: true });
  for (const d of ['web/dist', 'src']) mkdirSync(path.join(dir, d), { recursive: true });
  writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  writeFileSync(path.join(dir, 'web/dist/index.html'), '');
  writeFileSync(path.join(dir, 'node_modules/.healwright-setup'), createHash('sha256').update('{}').digest('hex'));
  writeFileSync(path.join(dir, 'node_modules/tsx/dist/cli.mjs'), `import http from 'node:http'; http.createServer((q, r) => r.end('{"mode":"none"}')).listen(process.env.PORT);`);
  const script = path.join(dir, 'scripts/easy-start.mjs');
  const first = spawn(process.execPath, [script], { env });
  try {
    let out = '';
    first.stdout.on('data', (d) => { out += d; });
    await expect.poll(() => out, { timeout: 20_000 }).toContain(`healwright is running: http://localhost:${port}`);
    const second = spawnSync(process.execPath, [script], { env, encoding: 'utf8', timeout: 20_000 });
    expect(second.stdout).toContain('already running');
    expect(second.status).toBe(0);
  } finally { first.kill('SIGTERM'); }
});
