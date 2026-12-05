import path from 'node:path';
import { parseArgs } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ConfigError, toTestCase } from '../ci/sources.js';
import { eventsToTest, parseEventLines, recordWindowsApp, type UiaEvent } from './recorder.js';
import { generateDesktopTest } from './codegen.js';
import { driverUrl } from './app.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv }

export const DESKTOP_HELP = `healwright desktop: Windows desktop app tests

Usage:
  healwright desktop record --app <exe> [--args "<arguments>"] [--out test.json] [--name <name>] [--seconds <n>]
  healwright desktop record --window "<title text>" [--out test.json]   attach to an open window
  healwright desktop import <events.jsonl> [--app <exe>] [--out test.json] [--name <name>]
  healwright desktop code <test.json>                                   print a WebdriverIO spec
  healwright desktop doctor [--driver <url>]                            check the Windows driver is reachable

record runs on Windows only (UI Automation). Use the app, then press Enter
(or close the app) to finish. Run the saved test with:
  healwright run test.json --windows-driver http://127.0.0.1:4723
`;

export async function desktopCmd(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') { io.out(DESKTOP_HELP); return sub ? 0 : 2; }
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true, strict: true,
    options: {
      app: { type: 'string' }, args: { type: 'string' }, window: { type: 'string' }, out: { type: 'string' },
      name: { type: 'string' }, seconds: { type: 'string' }, driver: { type: 'string' }, events: { type: 'string' },
    },
  });
  const save = (test: unknown, warnings: string[]) => {
    for (const w of warnings) io.err(`healwright: ${w}`);
    const json = JSON.stringify(test, null, 2) + '\n';
    if (values.out) {
      const f = path.resolve(io.cwd, values.out);
      writeFileSync(f, json);
      io.out(`Saved ${(test as { actions: unknown[] }).actions.length} step(s) to ${path.relative(io.cwd, f) || f}`);
    } else io.out(json);
  };

  if (sub === 'record') {
    if (!values.app && !values.window) throw new ConfigError('record needs --app <exe> or --window "<title>"');
    const seconds = values.seconds ? Number(values.seconds) : undefined;
    let stopRecording!: () => void;
    const stop = new Promise<void>((r) => { stopRecording = r; });
    io.err('healwright: recording. Use the app, then press Enter here (or close the app) to finish.');
    const onLine = () => stopRecording();
    if (process.stdin.isTTY) { process.stdin.resume(); process.stdin.once('data', onLine); }
    const events = await recordWindowsApp({
      app: values.app, appArguments: values.args, window: values.window, seconds, stop,
      onEvent: (e) => { if (e.kind !== 'start' && e.kind !== 'stop') io.err(`  ${e.kind} ${e.controlType ?? ''} ${e.name ? JSON.stringify(e.name) : ''}`.trimEnd()); },
    }).finally(() => { process.stdin.off('data', onLine); process.stdin.pause(); });
    if (values.events) writeFileSync(path.resolve(io.cwd, values.events), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const { test, warnings } = eventsToTest(events, { name: values.name, app: values.app, appArguments: values.args, attachWindow: values.window });
    save(test, warnings);
    return test.actions.length ? 0 : 1;
  }
  if (sub === 'import') {
    if (positionals.length !== 1) throw new ConfigError('import takes one events file (JSON lines from record-uia.ps1)');
    const f = path.resolve(io.cwd, positionals[0]);
    if (!existsSync(f)) throw new ConfigError(`Not found: ${positionals[0]}`);
    const events: UiaEvent[] = parseEventLines(readFileSync(f, 'utf8'));
    const { test, warnings } = eventsToTest(events, { name: values.name, app: values.app, appArguments: values.args, attachWindow: values.window });
    save(test, warnings);
    return 0;
  }
  if (sub === 'code') {
    if (positionals.length !== 1) throw new ConfigError('code takes one test JSON file');
    const t = toTestCase(JSON.parse(readFileSync(path.resolve(io.cwd, positionals[0]), 'utf8')), 'test');
    if (t.platform !== 'windows') throw new ConfigError('Not a Windows desktop test (platform is not "windows")');
    io.out(generateDesktopTest(t));
    return 0;
  }
  if (sub === 'doctor') {
    const url = values.driver ?? driverUrl(io.env);
    try {
      const res = await fetch(url.replace(/\/+$/, '') + '/status');
      const body = await res.text();
      io.out(`Windows driver at ${url}: HTTP ${res.status} ${body.slice(0, 300)}`);
      return res.ok ? 0 : 1;
    } catch (e) {
      io.err(`healwright: Windows driver at ${url} is not reachable (${(e as Error).message}).`);
      io.err('Start WinAppDriver (Developer Mode on) or Appium with the windows driver. See docs/WINDOWS.md.');
      return 1;
    }
  }
  throw new ConfigError(`Unknown desktop command "${sub}". Try: healwright desktop --help`);
}
