import { createServer, type IncomingMessage, type Server } from 'node:http';

/**
 * A stand-in for WinAppDriver / Appium's Windows driver, so desktop replay,
 * healing and codegen can be tested on Linux CI. It serves the W3C WebDriver
 * subset healwright uses over a small simulated Win32 app ("Demo Sign-in"),
 * evaluates the locator forms healwright emits (accessibility id, name, class
 * name, tag name and a practical XPath subset) and renders the UIA tree as
 * page-source XML the way the real drivers do.
 *
 * mode 'legacy' imitates WinAppDriver 1.2: JSON Wire style responses, no W3C
 * /actions (so double/right clicks fall back to /moveto + /doubleclick).
 */

export interface FakeNode {
  tag: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  parent?: FakeNode;
}

const W3C = 'element-6066-11e4-a07c-4d3352a0b1bb';

function node(tag: string, attrs: Record<string, string>, children: FakeNode[] = []): FakeNode {
  const n: FakeNode = { tag, attrs: { IsEnabled: 'True', IsOffscreen: 'False', ClassName: defaultClass(tag), ...attrs }, children };
  for (const c of children) c.parent = n;
  return n;
}
function defaultClass(tag: string) { return ({ Button: 'Button', Edit: 'Edit', CheckBox: 'Button', ComboBox: 'ComboBox', ListItem: 'ListBoxItem', Text: 'Static', List: 'ListBox', Window: 'DemoWindow', Pane: 'Panel' } as Record<string, string>)[tag] ?? tag; }

export function demoApp(): FakeNode {
  return node('Window', { Name: 'Demo Sign-in', AutomationId: '', ClassName: 'DemoWindow', NativeWindowHandle: '263508' }, [
    node('Pane', { Name: 'Credentials', AutomationId: 'credentials' }, [
      node('Text', { Name: 'User name' }),
      node('Edit', { Name: 'User name', AutomationId: 'userName', 'Value.Value': '' }),
      node('Text', { Name: 'Password' }),
      node('Edit', { Name: 'Password', AutomationId: 'password', 'Value.Value': '', IsPassword: 'True' }),
      node('CheckBox', { Name: 'Remember me', AutomationId: 'remember', 'Toggle.ToggleState': '0' }),
      node('ComboBox', { Name: 'Region', AutomationId: 'region', 'Value.Value': 'Europe' }, [
        node('List', { Name: 'Region', AutomationId: '', IsOffscreen: 'True' }, [
          node('ListItem', { Name: 'Europe', IsOffscreen: 'True' }),
          node('ListItem', { Name: 'Asia', IsOffscreen: 'True' }),
          node('ListItem', { Name: 'Americas', IsOffscreen: 'True' }),
        ]),
      ]),
    ]),
    node('Pane', { Name: 'Actions', AutomationId: '' }, [
      node('Button', { Name: 'Sign in', AutomationId: 'signInButton' }),
      node('Button', { Name: 'Cancel', AutomationId: 'cancelButton' }),
    ]),
    node('List', { Name: 'Files', AutomationId: 'files' }, [
      node('ListItem', { Name: 'Report.pdf' }),
      node('ListItem', { Name: 'Notes.txt' }),
    ]),
    node('Text', { Name: 'Ready', AutomationId: 'status' }),
  ]);
}

export function* walk(n: FakeNode): Generator<FakeNode> { yield n; for (const c of n.children) yield* walk(c); }

export function findNode(root: FakeNode, pred: (n: FakeNode) => boolean): FakeNode {
  for (const n of walk(root)) if (pred(n)) return n;
  throw new Error('fake: node not found');
}
export const byId = (root: FakeNode, id: string) => findNode(root, (n) => n.attrs.AutomationId === id);

// ----------------------------------------------------------------- XPath subset

type Pred = { index: number } | { attr: string; value: string; contains?: boolean };
interface Step { descendant: boolean; name: string; preds: Pred[] }

function parseXPath(x: string): Step[] {
  const steps: Step[] = [];
  let i = 0;
  if (x.startsWith('.')) i = 1;
  while (i < x.length) {
    let descendant = false;
    if (x.startsWith('//', i)) { descendant = true; i += 2; } else if (x[i] === '/') i += 1; else throw new Error(`bad xpath ${x}`);
    let name = '';
    while (i < x.length && /[\w*]/.test(x[i])) name += x[i++];
    const preds: Pred[] = [];
    while (x[i] === '[') {
      let depth = 0, j = i, q: string | null = null;
      for (; j < x.length; j++) {
        const c = x[j];
        if (q) { if (c === q) q = null; continue; }
        if (c === '"' || c === "'") q = c;
        else if (c === '[') depth++;
        else if (c === ']' && --depth === 0) break;
      }
      const body = x.slice(i + 1, j).trim();
      i = j + 1;
      let m: RegExpMatchArray | null;
      if (/^\d+$/.test(body)) preds.push({ index: Number(body) });
      else if ((m = body.match(/^@([\w.]+)\s*=\s*(?:"([^"]*)"|'([^']*)')$/))) preds.push({ attr: m[1], value: m[2] ?? m[3] });
      else if ((m = body.match(/^contains\(\s*@([\w.]+)\s*,\s*(?:"([^"]*)"|'([^']*)')\s*\)$/))) preds.push({ attr: m[1], value: m[2] ?? m[3], contains: true });
      else throw new Error(`fake driver: unsupported xpath predicate [${body}]`);
    }
    steps.push({ descendant, name, preds });
  }
  return steps;
}

export function evalXPath(doc: FakeNode, x: string, from?: FakeNode): FakeNode[] {
  // Document node above the window, as the real drivers expose it.
  const top: FakeNode = from ?? { tag: '#doc', attrs: {}, children: [doc] };
  let cur: FakeNode[] = [top];
  for (const s of parseXPath(x)) {
    const next: FakeNode[] = [];
    for (const c of cur) {
      const pool = s.descendant ? [...walk(c)].slice(1) : c.children;
      let matches = pool.filter((n) => s.name === '*' || n.tag === s.name);
      for (const p of s.preds) {
        if ('index' in p) {
          // positional predicate counts among same-name siblings of each parent
          matches = matches.filter((n) => {
            const sibs = (n.parent?.children ?? [n]).filter((y) => s.name === '*' || y.tag === s.name);
            return sibs.indexOf(n) + 1 === p.index;
          });
        } else matches = matches.filter((n) => (p.contains ? (n.attrs[p.attr] ?? '').includes(p.value) : n.attrs[p.attr] === p.value));
      }
      for (const m of matches) if (!next.includes(m)) next.push(m);
    }
    cur = next;
  }
  return cur;
}

function xml(n: FakeNode): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
  return n.children.length ? `<${n.tag}${attrs}>${n.children.map(xml).join('')}</${n.tag}>` : `<${n.tag}${attrs} />`;
}

// ----------------------------------------------------------------- server

export interface FakeDriverOptions { mode?: 'w3c' | 'legacy'; app?: () => FakeNode }

export class FakeWindowsDriver {
  server!: Server;
  url = '';
  /** The app's window; tests mutate it to simulate UI changes. */
  app: FakeNode;
  sessions = new Map<string, { root: FakeNode; caps: Record<string, unknown>; isRoot: boolean }>();
  /** Every command received, e.g. "POST /element/:id/click Sign in". */
  log: string[] = [];
  createdCaps: Record<string, unknown>[] = [];
  closed = false;
  private ids = new Map<string, FakeNode>();
  private idOf = new Map<FakeNode, string>();
  private nextId = 1;

  constructor(private opts: FakeDriverOptions = {}) { this.app = (opts.app ?? demoApp)(); }

  get mode() { return this.opts.mode ?? 'w3c'; }
  status() { return byId(this.app, 'status').attrs.Name; }
  value(id: string) { return byId(this.app, id).attrs['Value.Value']; }

  async start() {
    this.server = createServer((req, res) => {
      void this.handle(req).then(
        ({ code, body }) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); },
        (e) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ value: { error: 'unknown error', message: String(e?.message ?? e) } })); },
      );
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    const a = this.server.address();
    this.url = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
    return this;
  }
  async stop() { await new Promise<void>((r) => this.server.close(() => r())); }

  private ref(n: FakeNode) {
    let id = this.idOf.get(n);
    if (!id) { id = `el-${this.nextId++}`; this.idOf.set(n, id); this.ids.set(id, n); }
    return this.mode === 'legacy' ? { ELEMENT: id } : { [W3C]: id };
  }

  private ok(value: unknown, sessionId?: string) {
    return { code: 200, body: this.mode === 'legacy' ? { sessionId: sessionId ?? null, status: 0, value } : { value } };
  }
  private err(code: number, error: string, message: string) {
    return { code, body: this.mode === 'legacy' && error === 'no such element' ? { status: 7, value: { message } } : { value: { error, message } } };
  }

  private async handle(req: IncomingMessage): Promise<{ code: number; body: unknown }> {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url ?? '';
    const method = req.method ?? 'GET';
    if (url === '/status') return this.ok({ ready: true, build: { version: 'fake' } });
    if (method === 'POST' && url === '/session') {
      const caps = this.mode === 'legacy' ? body.desiredCapabilities ?? {} : body.capabilities?.alwaysMatch ?? {};
      this.createdCaps.push(caps);
      const app = caps.app ?? caps['appium:app'];
      const attach = caps.appTopLevelWindow ?? caps['appium:appTopLevelWindow'];
      const id = `s${this.sessions.size + 1}-${Date.now().toString(36)}`;
      if (app === 'Root') {
        const desktop: FakeNode = { tag: 'Pane', attrs: { Name: 'Desktop 1', ClassName: '#32769' }, children: [this.app] };
        this.sessions.set(id, { root: desktop, caps, isRoot: true });
      } else {
        if (attach && Number(attach) !== Number(this.app.attrs.NativeWindowHandle)) return this.err(500, 'unknown error', 'window not found');
        if (!app && !attach) return this.err(400, 'invalid argument', 'app capability is required');
        this.closed = false;
        this.sessions.set(id, { root: this.app, caps, isRoot: false });
      }
      this.log.push(`new session ${app ?? `attach ${attach}`}`);
      return this.mode === 'legacy' ? { code: 200, body: { sessionId: id, status: 0, value: caps } } : this.ok({ sessionId: id, capabilities: caps });
    }
    const m = url.match(/^\/session\/([^/]+)(\/.*)?$/);
    if (!m) return this.err(404, 'unknown command', `unknown ${method} ${url}`);
    const s = this.sessions.get(m[1]);
    if (!s) return this.err(404, 'invalid session id', 'no session');
    const rest = m[2] ?? '';
    const sid = m[1];
    if (method === 'DELETE' && rest === '') { this.sessions.delete(sid); return this.ok(null, sid); }
    if (rest === '/timeouts' || rest === '/timeouts/implicit_wait') return this.ok(null, sid);
    if (rest === '/title') return this.ok(s.isRoot ? 'Desktop' : this.app.attrs.Name, sid);
    if (rest === '/source') return this.ok(`<?xml version="1.0" encoding="utf-16"?>${xml(s.root)}`, sid);
    if (rest === '/screenshot') return this.ok('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', sid);
    if (rest === '/window/handles' || rest === '/window_handles') return this.ok(['0x40554'], sid);
    if (rest === '/window' && method === 'POST') return this.ok(null, sid);
    if (rest === '/window' && method === 'DELETE') { this.closed = true; this.log.push('close window'); return this.ok(null, sid); }
    if (rest === '/actions') {
      if (this.mode === 'legacy') return this.err(404, 'unknown command', 'Unknown command: actions');
      if (method === 'DELETE') return this.ok(null, sid);
      return this.performActions(body.actions, sid);
    }
    if (rest === '/moveto') { this.pointer = this.ids.get(body.element); return this.ok(null, sid); }
    if (rest === '/doubleclick') { if (this.pointer) this.dblclick(this.pointer); return this.ok(null, sid); }
    if (rest === '/click') { if (this.pointer) { if (body.button === 2) this.rightClick(this.pointer); else this.click(this.pointer); } return this.ok(null, sid); }
    if (rest === '/keys') { this.log.push(`keys ${JSON.stringify((body.value ?? []).join(''))}`); return this.ok(null, sid); }

    const find = rest.match(/^(?:\/element\/([^/]+))?\/elements?$/);
    if (find && method === 'POST') {
      const scope = find[1] ? this.ids.get(find[1]) : undefined;
      const found = this.find(s.root, body.using, body.value, scope);
      this.log.push(`find ${body.using}=${body.value} -> ${found.length}`);
      if (rest.endsWith('/elements')) return this.ok(found.map((n) => this.ref(n)), sid);
      return found.length ? this.ok(this.ref(found[0]), sid) : this.err(404, 'no such element', 'An element could not be located');
    }
    const el = rest.match(/^\/element\/([^/]+)\/(\w+)(?:\/(.+))?$/);
    if (el) {
      const n = this.ids.get(el[1]);
      if (!n) return this.err(404, 'stale element reference', 'stale');
      const label = n.attrs.Name || n.attrs.AutomationId;
      switch (el[2]) {
        case 'click': this.log.push(`click ${label}`); this.click(n); return this.ok(null, sid);
        case 'clear':
          if (n.tag !== 'Edit') return this.err(400, 'invalid element state', 'element does not support ValuePattern');
          this.log.push(`clear ${label}`); n.attrs['Value.Value'] = ''; return this.ok(null, sid);
        case 'value': {
          const text: string = body.text ?? (body.value ?? []).join('');
          this.log.push(`type ${label} ${JSON.stringify(text)}`);
          if (n.tag === 'Edit') {
            let v = n.attrs['Value.Value'] ?? '';
            if (text.includes('a')) v = '';
            v += text.replace(/[-]/g, '');
            n.attrs['Value.Value'] = v;
          }
          return this.ok(null, sid);
        }
        case 'text': return this.ok(n.attrs['Value.Value'] !== undefined && n.tag === 'Edit' ? n.attrs['Value.Value'] : n.attrs.Name ?? '', sid);
        case 'attribute': return this.ok(n.attrs[decodeURIComponent(el[3] ?? '')] ?? null, sid);
        case 'displayed': return this.ok(n.attrs.IsOffscreen !== 'True', sid);
        case 'enabled': return this.ok(n.attrs.IsEnabled !== 'False', sid);
        case 'selected': return this.ok(n.attrs['Toggle.ToggleState'] === '1' || n.attrs['SelectionItem.IsSelected'] === 'True', sid);
        case 'name': return this.ok(this.mode === 'legacy' ? `ControlType.${n.tag}` : n.tag, sid);
        case 'rect': return this.ok({ x: 0, y: 0, width: 10, height: 10 }, sid);
      }
    }
    return this.err(404, 'unknown command', `unknown ${method} ${rest}`);
  }

  private pointer?: FakeNode;

  private performActions(actions: Array<{ type: string; actions: Array<{ type: string; origin?: Record<string, string>; button?: number; value?: string }> }>, sid: string) {
    for (const seq of actions) {
      if (seq.type === 'key') { this.log.push(`keys ${JSON.stringify(seq.actions.filter((a) => a.type === 'keyDown').map((a) => a.value).join(''))}`); continue; }
      let target: FakeNode | undefined;
      let downs = 0; let button = 0; let dragFrom: FakeNode | undefined;
      for (const a of seq.actions) {
        if (a.type === 'pointerMove' && a.origin) {
          const t = this.ids.get(a.origin[W3C] ?? a.origin.ELEMENT);
          if (downs > 0 && target && t !== target) dragFrom = target;
          target = t;
        }
        if (a.type === 'pointerDown') { downs++; button = a.button ?? 0; }
      }
      if (!target) continue;
      if (dragFrom) { this.log.push(`drag ${dragFrom.attrs.Name} -> ${target.attrs.Name}`); continue; }
      if (downs >= 2) this.dblclick(target);
      else if (downs === 1 && button === 2) this.rightClick(target);
      else if (downs === 0) this.log.push(`hover ${target.attrs.Name}`);
      else this.click(target);
    }
    return this.ok(null, sid);
  }

  private find(root: FakeNode, using: string, value: string, scope?: FakeNode): FakeNode[] {
    const pool = [...walk(scope ?? root)].slice(scope ? 1 : 0);
    switch (using) {
      case 'accessibility id': case 'id': return pool.filter((n) => n.attrs.AutomationId === value);
      case 'name': return pool.filter((n) => n.attrs.Name === value);
      case 'class name': return pool.filter((n) => n.attrs.ClassName === value);
      case 'tag name': return pool.filter((n) => n.tag === value);
      case 'xpath': return evalXPath(root, value, scope);
      default: throw new Error(`fake driver: unsupported locator strategy ${using}`);
    }
  }

  private setStatus(s: string) { byId(this.app, 'status').attrs.Name = s; }

  private click(n: FakeNode) {
    const a = n.attrs;
    if (n.tag === 'CheckBox') a['Toggle.ToggleState'] = a['Toggle.ToggleState'] === '1' ? '0' : '1';
    if (n.tag === 'ComboBox') for (const x of walk(n)) if (x !== n) x.attrs.IsOffscreen = 'False';
    if (n.tag === 'ListItem' && n.parent?.parent?.tag === 'ComboBox') {
      const combo = n.parent.parent;
      combo.attrs['Value.Value'] = a.Name;
      for (const x of walk(combo)) if (x !== combo) x.attrs.IsOffscreen = 'True';
    }
    if (n.tag === 'Button' && /sign ?in|log ?in/i.test(a.Name ?? '')) {
      const user = this.value('userName');
      const pass = this.value('password');
      this.setStatus(pass === 'hunter2' && user ? `Welcome, ${user}` : 'Wrong user name or password');
    }
    if (n.tag === 'Button' && a.Name === 'Cancel') this.setStatus('Cancelled');
  }
  private dblclick(n: FakeNode) { this.log.push(`dblclick ${n.attrs.Name}`); if (n.tag === 'ListItem') this.setStatus(`Opened ${n.attrs.Name}`); }
  private rightClick(n: FakeNode) { this.log.push(`rightclick ${n.attrs.Name}`); this.setStatus(`Menu for ${n.attrs.Name}`); }
}
