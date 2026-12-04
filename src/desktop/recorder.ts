import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { newId, type Action, type ElementTarget, type TestCase } from '../model/actions.js';
import { absolutePathXPath, roleOf, selectorsFromCounts } from './uia.js';

/**
 * Turns the Windows recorder's event stream (record-uia.ps1, JSON lines) into
 * healwright steps. Kept separate from the PowerShell side so it can be unit
 * tested on any OS.
 */

export interface UiaPathEntry { controlType: string; name?: string; automationId?: string; className?: string; index?: number; of?: number }

export interface UiaEvent {
  kind: 'start' | 'invoke' | 'select' | 'value' | 'toggle' | 'window' | 'stop' | 'error';
  ts?: number;
  controlType?: string;
  automationId?: string;
  name?: string;
  className?: string;
  frameworkId?: string;
  isPassword?: boolean;
  windowTitle?: string;
  path?: UiaPathEntry[];
  counts?: { automationId?: number; name?: number; typeAndName?: number; className?: number };
  value?: string;
  state?: string;
  app?: string;
  processId?: number;
  message?: string;
}

export interface DesktopRecording {
  test: TestCase;
  warnings: string[];
}

export function parseEventLines(text: string): UiaEvent[] {
  const out: UiaEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try { out.push(JSON.parse(s)); } catch { /* partial line */ }
  }
  return out;
}

export function targetFromEvent(e: UiaEvent): ElementTarget {
  const controlType = e.controlType ?? 'Custom';
  const attributes: Record<string, string> = {};
  if (e.automationId) attributes.AutomationId = e.automationId;
  if (e.className) attributes.ClassName = e.className;
  if (e.frameworkId) attributes.FrameworkId = e.frameworkId;
  return {
    tagName: controlType,
    role: roleOf(controlType),
    accessibleName: e.name || undefined,
    attributes,
    selectors: selectorsFromCounts(
      { controlType, automationId: e.automationId, name: e.name, className: e.className, xpath: e.path?.length ? absolutePathXPath(e.path) : undefined },
      e.counts ?? {},
    ),
  };
}

/** Same element: same semantic locators (the positional XPath is ignored when there are others). */
const key = (t: ElementTarget) => {
  const sem = t.selectors.filter((s) => s.strategy !== 'xpath');
  return JSON.stringify((sem.length ? sem : t.selectors).map((s) => [s.strategy, s.value, s.options?.name]));
};
const sameElement = (a: ElementTarget, b: ElementTarget) => key(a) === key(b);

/** A secret variable name for a password field, e.g. "Password" -> APP_PASSWORD. */
function secretName(e: UiaEvent, used: Set<string>): string {
  const base = ('APP_' + (e.automationId || e.name || 'PASSWORD')).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/_+$/, '').slice(0, 40);
  let n = base;
  for (let i = 2; used.has(n); i++) n = `${base}_${i}`;
  used.add(n);
  return n;
}

/**
 * Events -> steps:
 *  invoke             -> click
 *  value (repeated)   -> one fill with the final text (password fields -> secret variable)
 *  toggle On/Off      -> check / uncheck
 *  select ListItem in a ComboBox -> select on the combo box; RadioButton -> check; otherwise click
 */
export function eventsToTest(events: UiaEvent[], opts: { name?: string; app?: string; appArguments?: string; attachWindow?: string; projectId?: string } = {}): DesktopRecording {
  const warnings: string[] = [];
  const start = events.find((e) => e.kind === 'start');
  const app = opts.app ?? start?.app ?? '';
  const appName = (app.split(/[\\/]/).pop() || opts.attachWindow || 'app').toLowerCase();
  const url = `app://${appName}`;
  const actions: Action[] = [];
  const secrets = new Set<string>();
  let lastWindow = start?.windowTitle;

  for (const e of events) {
    if (e.kind === 'error') { warnings.push(`recorder: ${e.message}`); continue; }
    if (e.kind === 'window') { lastWindow = e.windowTitle ?? e.name; continue; }
    if (!['invoke', 'select', 'value', 'toggle'].includes(e.kind)) continue;
    const target = targetFromEvent(e);
    const base = { id: newId('act'), timestamp: e.ts ?? Date.now(), pageAlias: 'page', target, metadata: { url, title: e.windowTitle ?? lastWindow } };
    const prev = actions[actions.length - 1];

    if (e.kind === 'value') {
      if (prev?.type === 'fill' && sameElement(prev.target, target)) {
        if (!prev.secretVariable) prev.value = e.value ?? '';
        prev.timestamp = base.timestamp;
        continue;
      }
      if (e.isPassword) {
        const v = secretName(e, secrets);
        actions.push({ ...base, type: 'fill', value: '••••••', secretVariable: v });
        warnings.push(`password field recorded as secret ${v}: set it as an environment variable when you run the test`);
      } else actions.push({ ...base, type: 'fill', value: e.value ?? '' });
      continue;
    }
    if (e.kind === 'toggle') {
      const on = /^on$|^1$/i.test(e.state ?? '');
      if (/^indeterminate$|^2$/i.test(e.state ?? '')) { actions.push({ ...base, type: 'click' }); continue; }
      // An invoke on the same element right before is the same user click.
      if (prev && prev.type === 'click' && prev.target && sameElement(prev.target, target) && base.timestamp - prev.timestamp < 1000) actions.pop();
      actions.push({ ...base, type: on ? 'check' : 'uncheck' });
      continue;
    }
    if (e.kind === 'select') {
      const combo = [...(e.path ?? [])].reverse().slice(1).find((p) => p.controlType === 'ComboBox');
      if (e.controlType === 'RadioButton') { actions.push({ ...base, type: 'check' }); continue; }
      if (combo && e.controlType === 'ListItem') {
        const comboTarget = targetFromEvent({ kind: 'select', controlType: 'ComboBox', automationId: combo.automationId, name: combo.name, className: combo.className, counts: {} });
        actions.push({ ...base, type: 'select', target: comboTarget, values: [e.name ?? ''], labels: [e.name ?? ''] });
        continue;
      }
      actions.push({ ...base, type: 'click' });
      continue;
    }
    // invoke: drop a repeat of the same click fired twice by the framework
    if (prev?.type === 'click' && prev.target && sameElement(prev.target, target) && base.timestamp - prev.timestamp < 150) continue;
    actions.push({ ...base, type: 'click' });
  }

  const now = Date.now();
  const capabilities: Record<string, unknown> = {};
  if (opts.attachWindow) capabilities['healwright:attachWindow'] = opts.attachWindow;
  else capabilities.app = app;
  if (opts.appArguments) capabilities.appArguments = opts.appArguments;
  if (!actions.length) warnings.push('no steps were recorded');
  return {
    warnings,
    test: {
      id: newId('test'), name: opts.name ?? `${appName} flow`, projectId: opts.projectId ?? 'default', createdAt: now, updatedAt: now,
      viewport: { width: 1280, height: 800 }, variables: {}, actions, platform: 'windows', app: { capabilities },
    },
  };
}

/** Path to the PowerShell recorder shipped with healwright. */
export function recorderScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'record-uia.ps1');
}

/**
 * Runs the recorder (Windows only) until `stop` resolves, the app exits, or
 * `seconds` pass, and returns the raw events.
 */
export async function recordWindowsApp(o: { app?: string; appArguments?: string; window?: string; seconds?: number; stop?: Promise<void>; onEvent?: (e: UiaEvent) => void }): Promise<UiaEvent[]> {
  if (process.platform !== 'win32') throw new Error('Recording a desktop app needs Windows (UI Automation). Record on Windows, then run the test anywhere a Windows driver is reachable.');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', recorderScript()];
  if (o.app) args.push('-App', o.app);
  if (o.appArguments) args.push('-Arguments', o.appArguments);
  if (o.window) args.push('-Window', o.window);
  if (o.seconds) args.push('-Seconds', String(o.seconds));
  const child = spawn('powershell.exe', args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const events: UiaEvent[] = [];
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (l) => { const [e] = parseEventLines(l); if (e) { events.push(e); o.onEvent?.(e); } });
  void o.stop?.then(() => { try { child.stdin.write('stop\n'); } catch { /* exited */ } });
  await new Promise<void>((resolve, reject) => { child.on('error', reject); child.on('close', () => resolve()); });
  return events;
}
