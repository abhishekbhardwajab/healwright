/**
 * A fake Appium server for tests: speaks the W3C WebDriver HTTP protocol and
 * runs a tiny scripted Android app (login screen, then a home screen with a
 * swipeable offers carousel and a cart button). No emulator needed, so the
 * native engine, recorder and locator logic are tested end to end over HTTP.
 */
import http from 'node:http';
import { deflateSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';

const KEY = 'element-6066-11e4-a52e-4f735466cecf';

interface Node {
  key: string;
  cls: string;
  attrs: Record<string, string>;
  bounds: [number, number, number, number];
  children?: Node[];
  onClick?: () => void;
}

export class FakeApp {
  screen: 'login' | 'home' = 'login';
  username = '';
  password = '';
  error = '';
  offer = 1;
  cart = 0;
  /** Simulates an app update that renamed the login button's accessibility id. */
  renamedLogin = false;
  focused?: string;
  readonly log: string[] = [];

  tree(): Node {
    const kids: Node[] = this.screen === 'login' ? [
      { key: 'title', cls: 'android.widget.TextView', attrs: { text: 'Sign in' }, bounds: [100, 200, 980, 300] },
      { key: 'username', cls: 'android.widget.EditText', attrs: { 'resource-id': 'com.demo:id/username', text: this.username || 'Username', clickable: 'true', focusable: 'true' }, bounds: [100, 400, 980, 520] },
      { key: 'password', cls: 'android.widget.EditText', attrs: { 'resource-id': 'com.demo:id/password', text: '•'.repeat(this.password.length) || 'Password', password: 'true', clickable: 'true', focusable: 'true' }, bounds: [100, 560, 980, 680] },
      {
        key: 'login', cls: 'android.widget.Button', attrs: { 'content-desc': this.renamedLogin ? 'sign_in_button' : 'login', text: 'LOG IN', clickable: 'true' }, bounds: [100, 740, 980, 860],
        onClick: () => {
          if (this.username === 'alice' && this.password === 'pw123') { this.screen = 'home'; this.error = ''; } else this.error = 'Wrong username or password';
        },
      },
      ...(this.error ? [{ key: 'error', cls: 'android.widget.TextView', attrs: { 'resource-id': 'com.demo:id/error', text: this.error }, bounds: [100, 900, 980, 960] as [number, number, number, number] }] : []),
    ] : [
      { key: 'welcome', cls: 'android.widget.TextView', attrs: { 'resource-id': 'com.demo:id/welcome', text: `Welcome, ${this.username}` }, bounds: [100, 200, 980, 300] },
      {
        key: 'offers', cls: 'android.widget.HorizontalScrollView', attrs: { 'resource-id': 'com.demo:id/offers', scrollable: 'true' }, bounds: [0, 500, 1080, 900],
        children: [{ key: 'offer', cls: 'android.widget.TextView', attrs: { text: `Offer ${this.offer} of 3` }, bounds: [300, 650, 780, 750] }],
      },
      {
        key: 'add', cls: 'android.widget.LinearLayout', attrs: { clickable: 'true' }, bounds: [100, 1000, 980, 1120], onClick: () => { this.cart++; },
        children: [{ key: 'addLabel', cls: 'android.widget.TextView', attrs: { text: 'Add to cart' }, bounds: [380, 1030, 700, 1090] }],
      },
      { key: 'cart', cls: 'android.widget.TextView', attrs: { 'resource-id': 'com.demo:id/cart', text: `Cart: ${this.cart}` }, bounds: [100, 1200, 980, 1280] },
      { key: 'terms', cls: 'android.widget.CheckBox', attrs: { 'resource-id': 'com.demo:id/terms', text: 'Email me deals', checkable: 'true', checked: 'false', clickable: 'true' }, bounds: [100, 1320, 980, 1400] },
    ];
    return { key: 'root', cls: 'android.widget.FrameLayout', attrs: { package: 'com.demo' }, bounds: [0, 0, 1080, 2340], children: kids };
  }

  all(): Node[] {
    const out: Node[] = [];
    const visit = (n: Node) => { out.push(n); n.children?.forEach(visit); };
    visit(this.tree());
    return out;
  }

  byKey(key: string) { return this.all().find((n) => n.key === key); }

  click(n: Node) {
    this.log.push(`click ${n.key}`);
    if (n.cls === 'android.widget.EditText') this.focused = n.key;
    if (n.key === 'terms') { this.checked = !this.checked; return; }
    n.onClick?.();
  }
  checked = false;

  type(key: string, text: string) {
    this.log.push(`type ${key}`);
    if (key === 'username') this.username += text;
    else if (key === 'password') this.password += text;
  }
  clear(key: string) { if (key === 'username') this.username = ''; else if (key === 'password') this.password = ''; }

  tapAt(x: number, y: number) {
    const hit = this.all().filter((n) => n.onClick || n.attrs.clickable === 'true').filter((n) => x >= n.bounds[0] && x < n.bounds[2] && y >= n.bounds[1] && y < n.bounds[3]).pop();
    this.log.push(`tap ${Math.round(x)},${Math.round(y)} -> ${hit?.key ?? 'nothing'}`);
    if (hit) this.click(hit);
  }

  swipe(from: { x: number; y: number }, to: { x: number; y: number }) {
    this.log.push(`swipe ${Math.round(from.x)},${Math.round(from.y)} -> ${Math.round(to.x)},${Math.round(to.y)}`);
    if (this.screen === 'home' && from.y >= 500 && from.y < 900) {
      const dx = to.x - from.x;
      if (dx < -100) this.offer = Math.min(3, this.offer + 1);
      if (dx > 100) this.offer = Math.max(1, this.offer - 1);
    }
  }

  back() { this.log.push('back'); if (this.screen === 'home') this.screen = 'login'; }

  xml(): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const render = (n: Node, depth: number): string => {
      const t = n.key === 'terms' ? { ...n.attrs, checked: String(this.checked) } : n.attrs;
      const a = Object.entries({ class: n.cls, ...t, enabled: 'true', displayed: 'true', bounds: `[${n.bounds[0]},${n.bounds[1]}][${n.bounds[2]},${n.bounds[3]}]` }).map(([k, v]) => `${k}="${esc(v)}"`).join(' ');
      const pad = '  '.repeat(depth);
      return n.children?.length ? `${pad}<${n.cls} ${a}>\n${n.children.map((c) => render(c, depth + 1)).join('\n')}\n${pad}</${n.cls}>` : `${pad}<${n.cls} ${a}/>`;
    };
    return `<?xml version="1.0" encoding="UTF-8"?>\n<hierarchy rotation="0">\n${render(this.tree(), 1)}\n</hierarchy>`;
  }

  /** A half-scale PNG of the screen: elements as coloured boxes (no text), enough to see and click on. */
  png(): string {
    const W = 540, H = 1170;
    const px = Buffer.alloc(W * H * 3, 0xff);
    const fill = (x1: number, y1: number, x2: number, y2: number, rgb: [number, number, number]) => {
      for (let y = Math.max(0, y1 >> 1); y < Math.min(H, y2 >> 1); y++) for (let x = Math.max(0, x1 >> 1); x < Math.min(W, x2 >> 1); x++) px.set(rgb, (y * W + x) * 3);
    };
    const colour = (n: Node): [number, number, number] => n.cls.endsWith('Button') ? [79, 70, 229] : n.cls.endsWith('EditText') ? [226, 232, 240] : n.cls.endsWith('ScrollView') ? [220, 252, 231] : n.cls.endsWith('CheckBox') ? [254, 243, 199] : n.attrs.clickable === 'true' ? [199, 210, 254] : [148, 163, 184];
    for (const n of this.all().slice(1)) { const [x1, y1, x2, y2] = n.bounds; fill(x1, y1, x2, y2, colour(n)); }
    const raw = Buffer.alloc((W * 3 + 1) * H);
    for (let y = 0; y < H; y++) px.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3);
    const crcTable = Array.from({ length: 256 }, (_, k) => { let c = k; for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (b: Buffer) => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
  }

  /** The locator subset the engine and recorder produce. */
  find(using: string, value: string): Node[] {
    const nodes = this.all();
    if (using === 'accessibility id') return nodes.filter((n) => n.attrs['content-desc'] === value);
    if (using === 'id') return nodes.filter((n) => n.attrs['resource-id'] === value || n.attrs['resource-id'] === `com.demo:id/${value}`);
    if (using === 'class name') return nodes.filter((n) => n.cls === value);
    if (using === 'xpath') return this.xpath(value);
    throw Object.assign(new Error(`Locator strategy '${using}' is not supported`), { w3c: 'invalid selector' });
  }

  private xpath(x: string): Node[] {
    const unq = (s: string) => s.replace(/^'(.*)'$/, '$1');
    const pred = x.match(/^\/\/([\w.*]+)\[(.*)\]$/);
    if (pred) {
      const [, tag, cond] = pred;
      const tests = cond.split(/\s+and\s+/).map((c) => c.match(/^@([\w-]+)=('.*')$/)).filter(Boolean) as RegExpMatchArray[];
      return this.all().filter((n) => (tag === '*' || n.cls === tag) && tests.every(([, k, v]) => (k === 'class' ? n.cls : n.key === 'terms' && k === 'checked' ? String(this.checked) : n.attrs[k]) === unq(v)));
    }
    if (x.startsWith('/') && !x.startsWith('//')) {
      let cur: Node[] = [{ key: '#', cls: '#', attrs: {}, bounds: [0, 0, 0, 0], children: [this.tree()] }];
      for (const part of x.slice(1).split('/')) {
        const m = part.match(/^([\w.]+)(?:\[(\d+)\])?$/);
        if (!m) return [];
        const next: Node[] = [];
        for (const c of cur) {
          const same = (c.children ?? []).filter((k) => k.cls === m[1]);
          if (m[2]) { const k = same[Number(m[2]) - 1]; if (k) next.push(k); } else next.push(...same);
        }
        cur = next;
      }
      return cur;
    }
    return [];
  }
}

/** `restart`: every session starts the app afresh, as Appium does unless noReset is set. */
export async function startFakeAppium(app = new FakeApp(), options: { restart?: boolean } = {}) {
  let session: string | null = null;
  const caps: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ value })); };
    const fail = (status: number, error: string, message: string) => send(status, { error, message, stacktrace: '' });
    const url = req.url ?? '';
    const m = url.match(/^\/session(?:\/([^/]+))?(\/.*)?$/);
    if (!m) return fail(404, 'unknown command', url);
    const [, sid, rest = ''] = m;
    if (!sid) {
      if (req.method !== 'POST') return fail(404, 'unknown command', url);
      session = 's-' + Date.now();
      if (options.restart) Object.assign(app, new FakeApp(), { log: app.log });
      caps.push(body.capabilities?.alwaysMatch ?? {});
      return send(200, { sessionId: session, capabilities: { platformName: 'Android', 'appium:deviceName': 'Fake Pixel', 'appium:platformVersion': '15' } });
    }
    if (sid !== session) return fail(404, 'invalid session id', 'No such session');
    if (req.method === 'DELETE' && !rest) { session = null; return send(200, null); }
    const elOf = (key: string) => app.byKey(key);
    try {
      if (rest === '/elements' && req.method === 'POST') return send(200, app.find(body.using, body.value).map((n) => ({ [KEY]: n.key })));
      if (rest === '/source') return send(200, app.xml());
      if (rest === '/screenshot') return send(200, app.png());
      if (rest === '/window/rect') return send(200, { x: 0, y: 0, width: 1080, height: 2340 });
      if (rest === '/back') { app.back(); return send(200, null); }
      if (rest === '/url') { app.log.push(`url ${body.url}`); return send(200, null); }
      if (rest === '/element/active') return app.focused ? send(200, { [KEY]: app.focused }) : fail(404, 'no such element', 'nothing focused');
      if (rest === '/execute/sync') { app.log.push(`execute ${body.script} ${JSON.stringify(body.args)}`); if (body.script === 'mobile: pressKey' && body.args?.[0]?.keycode === 4) app.back(); return send(200, null); }
      if (rest === '/actions' && req.method === 'DELETE') return send(200, null);
      if (rest === '/actions' && req.method === 'POST') {
        for (const src of body.actions) {
          if (src.type === 'key') { for (const k of src.actions) if (k.type === 'keyDown' && app.focused) app.type(app.focused, k.value); continue; }
          const moves = src.actions.filter((a: { type: string }) => a.type === 'pointerMove');
          const first = moves[0]; const last = moves[moves.length - 1];
          if (moves.length > 1 && (Math.abs(last.x - first.x) > 20 || Math.abs(last.y - first.y) > 20)) app.swipe(first, last);
          else if (first) app.tapAt(first.x, first.y);
        }
        return send(200, null);
      }
      const em = rest.match(/^\/element\/([^/]+)\/(\w+)(?:\/(.+))?$/);
      if (em) {
        const n = elOf(em[1]);
        if (!n) return fail(404, 'stale element reference', 'element is gone');
        switch (em[2]) {
          // Like UiAutomator2: an element click is a tap on its centre (so a label's tap reaches its button).
          case 'click': if (n.onClick || n.cls === 'android.widget.EditText' || n.key === 'terms') app.click(n); else app.tapAt((n.bounds[0] + n.bounds[2]) / 2, (n.bounds[1] + n.bounds[3]) / 2); return send(200, null);
          case 'clear': app.clear(n.key); return send(200, null);
          case 'value': app.focused = n.key; app.type(n.key, body.text); return send(200, null);
          case 'text': return send(200, n.attrs.text ?? '');
          case 'attribute': { const a = decodeURIComponent(em[3]); return send(200, a === 'checked' && n.key === 'terms' ? String(app.checked) : n.attrs[a] ?? null); }
          case 'displayed': return send(200, true);
          case 'enabled': return send(200, true);
          case 'selected': return send(200, n.key === 'terms' && app.checked);
          case 'rect': return send(200, { x: n.bounds[0], y: n.bounds[1], width: n.bounds[2] - n.bounds[0], height: n.bounds[3] - n.bounds[1] });
        }
      }
      return fail(404, 'unknown command', `${req.method} ${rest}`);
    } catch (e) {
      return fail(400, (e as { w3c?: string }).w3c ?? 'unknown error', (e as Error).message);
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { app, url, caps, close: () => new Promise<void>((r) => server.close(() => r())) };
}
