import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import { newId, type Action, type AppTarget, type ElementTarget, type TestPlatform } from '../model/actions.js';
import { SecretVault } from '../recorder/secrets.js';
import { mergeAction, secretVariableName } from '../recorder/normalize.js';
import type { InputEvent, RecorderMode } from '../recorder/RecorderSession.js';
import { WebDriverClient } from '../webdriver/client.js';
import { resolveAppiumUrl, sessionCapabilities } from './appium.js';
import { describeNode, elementAt, parseSource, toW3C, walk, type NativeNode } from './source.js';
import { classifySwipe, type Point } from './touch.js';

export interface NativeRecorderOptions {
  artifactsDir: string;
  platform: Extract<TestPlatform, 'android' | 'ios'>;
  app?: AppTarget;
  /** Screen refresh while idle (ms). The screen also refreshes right after every input. */
  pollMs?: number;
  screenshots?: boolean;
  driver?: (serverUrl: string) => WebDriverClient;
  env?: NodeJS.ProcessEnv;
}

/**
 * Records a native app through Appium, the way the studio records a web page:
 * the studio shows the device screen and forwards clicks, drags and keys.
 *
 *  - click  → the element under the point is found in the UI hierarchy, gets
 *             ranked locators (accessibility id, resource id, text, path),
 *             a `tap` step is recorded and the tap is sent to the device
 *  - drag   → `swipe` (on the scrollable container under the finger, if any)
 *  - typing → `fill` into the field last tapped (password fields become secrets)
 *  - Back   → `goBack` (Android back button)
 *  - assert mode: the click picks the element for an assertion instead of tapping
 *
 * Same events and public surface as RecorderSession, so the studio server and
 * UI treat both alike. Events: 'actions', 'frame', 'pick', 'log', 'mode', 'tabs', 'closed'.
 */
export class NativeRecorderSession extends EventEmitter {
  readonly id = newId('rec');
  testId?: string;
  actions: Action[] = [];
  mode: RecorderMode = 'record';
  readonly vault = new SecretVault();
  /** No browser pages: native sessions cannot host a step replay. */
  readonly pages = new Map<string, Page>();
  readonly live = false;
  readonly hasTouch = true;
  readonly device = undefined;
  activeAlias = 'page';
  viewport = { width: 1080, height: 2340 };
  private wd!: WebDriverClient;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();
  private finger?: { start: Point; last: Point };
  private poller?: NodeJS.Timeout;
  private screencasting = false;
  /** Field that receives typed text: the last tapped editable element. */
  private field?: { target: ElementTarget; el: string; value: string; secret: boolean };
  private sourceCache?: { at: number; root: NativeNode };

  constructor(readonly opts: NativeRecorderOptions) {
    super();
    mkdirSync(opts.artifactsDir, { recursive: true });
  }

  get platform() { return this.opts.platform; }

  async start(url?: string) {
    const serverUrl = resolveAppiumUrl(this.opts.app, this.opts.env);
    this.wd = this.opts.driver ? this.opts.driver(serverUrl) : new WebDriverClient(serverUrl);
    const caps = sessionCapabilities({ platform: this.opts.platform, app: this.opts.app });
    this.log('info', `Starting ${caps.platformName} app session on ${this.wd.displayUrl}…`);
    await this.wd.newSession(caps);
    const r = await this.wd.windowRect().catch(() => null);
    if (r?.width && r.height) this.viewport = { width: r.width, height: r.height };
    this.log('info', 'App session started. Click to tap, drag to swipe, type to enter text.');
    this.emit('tabs', { tabs: [{ alias: 'page', url: `${this.opts.platform} app` }], active: 'page' });
    if (url) await this.navigate(url);
  }

  // --- screen -----------------------------------------------------------------------
  async startScreencast() {
    this.screencasting = true;
    await this.refreshScreen();
    const tick = () => {
      if (this.closed) return;
      this.poller = setTimeout(() => void this.refreshScreen().finally(tick), this.opts.pollMs ?? 1500);
    };
    tick();
  }

  private async refreshScreen() {
    if (!this.screencasting || this.closed) return;
    try {
      const data = await this.wd.screenshot();
      this.emit('frame', { data, alias: 'page', mime: 'image/png' });
    } catch (e) { if (!this.closed) this.log('warn', `Screen refresh failed: ${(e as Error).message}`); }
  }

  private async hierarchy(maxAgeMs = 0): Promise<NativeNode> {
    if (this.sourceCache && Date.now() - this.sourceCache.at <= maxAgeMs) return this.sourceCache.root;
    const root = parseSource(await this.wd.source());
    this.sourceCache = { at: Date.now(), root };
    return root;
  }

  // --- input from the studio ---------------------------------------------------------
  input(ev: InputEvent): Promise<void> {
    this.queue = this.queue.then(() => this.dispatch(ev)).catch((e) => this.log('warn', `input failed: ${(e as Error).message}`));
    return this.queue;
  }

  private async dispatch(ev: InputEvent) {
    if (this.closed) return;
    switch (ev.type) {
      case 'mousedown': if ((ev.button ?? 'left') === 'left') this.finger = { start: { x: ev.x, y: ev.y }, last: { x: ev.x, y: ev.y } }; return;
      case 'mousemove': if (this.finger) this.finger.last = { x: ev.x, y: ev.y }; return;
      case 'mouseup': {
        const f = this.finger;
        this.finger = undefined;
        if (!f) return;
        const swipe = classifySwipe(f.start, { x: ev.x, y: ev.y }, 20);
        if (swipe) await this.onSwipe(f.start, { x: ev.x, y: ev.y }, swipe);
        else await this.onTap(f.start);
        break;
      }
      case 'wheel': {
        const dy = ev.deltaY ?? 0;
        if (Math.abs(dy) < 1) return;
        const dist = Math.min(Math.round(this.viewport.height * 0.4), Math.max(100, Math.abs(dy) * 3));
        const from = { x: ev.x, y: ev.y };
        await this.onSwipe(from, { x: from.x, y: from.y + (dy > 0 ? -dist : dist) }, { direction: dy > 0 ? 'up' : 'down', distance: dist });
        break;
      }
      case 'text': await this.onText(ev.text); break;
      case 'keydown': await this.onKey(ev.key); break;
      case 'keyup': return;
    }
    this.sourceCache = undefined;
    setTimeout(() => void this.refreshScreen(), 350);
  }

  private async onTap(p: Point) {
    const root = await this.hierarchy();
    const node = elementAt(root, p.x, p.y);
    if (!node) { this.log('warn', 'Nothing to tap there'); return; }
    const target = describeNode(root, node, this.platform);
    if (this.mode === 'assert') {
      const text = target.text;
      this.emit('pick', { target, snapshot: { visible: true, text, enabled: node.attrs.enabled !== 'false', checked: node.attrs.checked === 'true' }, url: '', pageAlias: 'page' });
      return;
    }
    await this.wd.tap(p.x, p.y);
    if (this.mode !== 'record') return;
    this.push({ id: newId('step'), type: 'tap', target, timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } });
    const editable = /EditText|TextField|SecureTextField|SearchField|TextView$/.test(node.attrs.class ?? node.tag) && (node.attrs.focusable === 'true' || node.tag.startsWith('XCUI') || /EditText/.test(node.attrs.class ?? ''));
    if (editable) {
      const el = await this.findOne(target).catch(() => undefined);
      const secret = node.attrs.password === 'true' || node.tag === 'XCUIElementTypeSecureTextField';
      this.field = el ? { target, el, value: '', secret } : undefined;
    } else this.field = undefined;
  }

  private async onSwipe(from: Point, to: Point, s: { direction: 'up' | 'down' | 'left' | 'right'; distance: number }) {
    const root = await this.hierarchy();
    const hit = elementAt(root, from.x, from.y);
    // Swipe on the scrollable container under the finger, so replay finds the same list/carousel.
    let container: NativeNode | undefined;
    for (let n = hit; n && n.tag !== '#root'; n = n.parent) if (n.attrs.scrollable === 'true' || /ScrollView|RecyclerView|ListView|XCUIElementType(ScrollView|Table|CollectionView)/.test(n.attrs.class ?? n.tag)) { container = n; break; }
    await this.wd.swipe(from, to);
    if (this.mode !== 'record') return;
    const target = container ? describeNode(root, container, this.platform) : undefined;
    this.push({ id: newId('step'), type: 'swipe', direction: s.direction, distance: s.distance, ...(target ? { target } : {}), timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } });
    this.field = undefined;
  }

  private async onText(text: string) {
    const f = this.field;
    if (!f) { this.log('warn', 'Tap a text field first, then type'); return; }
    await this.wd.sendKeys(f.el, text);
    f.value += text;
    this.recordFill(f);
  }

  private async onKey(key: string) {
    const f = this.field;
    if (key.length === 1) { await this.onText(key); return; }
    if (key === 'Backspace' && f) {
      await this.wd.clear(f.el);
      f.value = f.value.slice(0, -1);
      if (f.value) await this.wd.sendKeys(f.el, f.value);
      this.recordFill(f);
      return;
    }
    if (key === 'Escape') { await this.history('goBack'); return; }
    if (key === 'Enter') {
      if (f) await this.wd.sendKeys(f.el, ''); else await this.wd.keys('');
      if (this.mode === 'record') this.push({ id: newId('step'), type: 'press', key: 'Enter', ...(f ? { target: f.target } : {}), timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } });
    }
  }

  private recordFill(f: NonNullable<NativeRecorderSession['field']>) {
    if (this.mode !== 'record') return;
    const a: Action = { id: newId('step'), type: 'fill', target: f.target, value: f.value, timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } };
    if (f.secret) {
      const name = secretVariableName(f.target);
      this.vault.set(name, f.value);
      a.secretVariable = name;
      a.value = '';
    }
    this.push(a);
  }

  private async findOne(t: ElementTarget): Promise<string> {
    for (const sel of t.selectors) {
      const { using, value } = toW3C(sel, this.platform);
      const found = await this.wd.findElements(using, value).catch(() => []);
      if (found.length === 1) return found[0];
    }
    throw new Error('Element not found');
  }

  private push(a: Action) {
    mergeAction(this.actions, a);
    this.emit('actions', this.actions);
    if (this.opts.screenshots !== false) void this.stepShot(this.actions[this.actions.length - 1]);
  }

  private async stepShot(a: Action) {
    await new Promise((r) => setTimeout(r, 400));
    if (this.closed) return;
    try {
      const file = `${this.id}-${a.id}.png`;
      writeFileSync(path.join(this.opts.artifactsDir, file), Buffer.from(await this.wd.screenshot(), 'base64'));
      a.metadata.screenshot = file;
      this.emit('actions', this.actions);
    } catch { /* app closed */ }
  }

  // --- commands with a web meaning -----------------------------------------------------
  /** Deep link (e.g. myapp://cart): opened by the app that handles it. */
  async navigate(url: string) {
    if (!/^[a-z][\w+.-]*:\/\//i.test(url)) throw new Error('In a native app, enter a deep link such as myapp://screen');
    if (this.mode === 'record') this.push({ id: newId('step'), type: 'navigate', url, timestamp: Date.now(), pageAlias: 'page', metadata: { url } });
    await this.wd.openUrl(url);
    this.sourceCache = undefined;
    setTimeout(() => void this.refreshScreen(), 500);
  }

  async history(kind: 'goBack' | 'goForward' | 'reload') {
    if (kind !== 'goBack') { this.log('warn', `${kind === 'reload' ? 'Reload' : 'Forward'} does not exist in a native app`); return; }
    await this.wd.back();
    this.field = undefined;
    if (this.mode === 'record') this.push({ id: newId('step'), type: 'goBack', timestamp: Date.now(), pageAlias: 'page', metadata: { url: '' } });
    setTimeout(() => void this.refreshScreen(), 400);
  }

  async setMode(mode: RecorderMode) { this.mode = mode; this.emit('mode', mode); }
  async switchTab() { /* one screen */ }
  addAction(a: Action, index?: number) {
    if (index === undefined) this.actions.push(a); else this.actions.splice(index, 0, a);
    this.emit('actions', this.actions);
  }
  async chooseOption(): Promise<void> { throw new Error('Dropdowns in native apps are recorded by tapping their options'); }
  registerUpload() { /* not in native apps */ }
  async resolveFileChooser(): Promise<void> { throw new Error('File choosers are not available in native app recording'); }

  /** Elements on the current screen, for an inspector view or the AI. */
  async elements(): Promise<ElementTarget[]> {
    const root = await this.hierarchy(1000);
    return [...walk(root)].filter((n) => n.attrs['content-desc'] || n.attrs['resource-id'] || n.attrs.text || (n.tag.startsWith('XCUI') && (n.attrs.name || n.attrs.label))).slice(0, 300).map((n) => describeNode(root, n, this.platform));
  }

  log(level: 'info' | 'warn' | 'error', message: string) { this.emit('log', { ts: Date.now(), level, message }); }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.poller);
    await this.queue.catch(() => {});
    await this.wd?.deleteSession();
    this.emit('closed');
  }
}
