import { EventEmitter } from 'node:events';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, CDPSession, Frame, Locator, Page, FileChooser } from 'playwright';
import { getBrowser } from './browser.js';
import {
  newId, type Action, type ElementTarget, type FrameHop, type ActionSignals,
} from '../model/actions.js';
import { SecretVault } from './secrets.js';
import { assertNavigable } from '../net/navigation.js';
import { browserNetworkFromEnv, guardContext, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import { buildLocator, frameRoot } from '../selectors/locator.js';
import { mergeAction, rawEventToAction, sameTarget, type RawEvent } from './normalize.js';
import type { DeviceSetting } from '../model/actions.js';
import { deviceContextOptions, deviceViewport } from '../mobile/devices.js';
import { classifySwipe, touchDrag, type Point } from '../mobile/touch.js';

export { sameTarget, type RawEvent };

const here = path.dirname(fileURLToPath(import.meta.url));
export const INJECTED = readFileSync(path.join(here, 'injected.js'), 'utf8');

export type RecorderMode = 'record' | 'paused' | 'assert' | 'off';

export interface RecorderOptions {
  artifactsDir: string;
  /** What the recording browser may reach (see src/net/browserGuard.ts). Default: BROWSER_NETWORK. */
  network?: BrowserNetworkPolicy;
  uploadsDir: string;
  viewport?: { width: number; height: number };
  /** 'vault' keeps secret values in memory for replay, 'never' discards them. */
  secrets?: 'vault' | 'never';
  screencast?: boolean;
  screenshots?: boolean;
  /**
   * Live browser mode: record in a real, visible Chromium window on the machine
   * running the studio. The user works directly in that window (address bar,
   * tabs, back/forward and native dropdowns included); the studio mirrors it.
   */
  live?: boolean;
  /**
   * Mobile web: emulate this device (viewport, user agent, touch). Input from
   * the studio's view is turned into touch: a click becomes a tap, a drag a swipe.
   */
  device?: DeviceSetting;
}

export interface CheckIdea {
  /** text: the page shows this text. visible: this thing is there. */
  kind: 'text' | 'visible';
  text: string;
  target: ElementTarget;
  pageAlias: string;
}

/** Runs in the page. A string, so the TypeScript runner adds no helpers to it. */
const CHECK_IDEAS = `(() => {
  const rp = window.__rp; if (!rp) return [];
  const SUCCESS = /thank|thanks|success|welcome|confirm|received|we('|\u2019)ll be in touch|order (number|placed)|has been (sent|saved|created|added)|signed in|logged in|you('|\u2019)re in/i;
  const LEAVE = /^(log|sign) ?(out|off)$/i;
  const PRIVATE = /\\S+@\\S+|\\d{4,}|\\d{1,2}[:/.]\\d{2}/;
  const shown = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && Number(s.opacity) > 0.1; };
  const words = (e) => (e.innerText || '').replace(/\\s+/g, ' ').trim();
  const found = [];
  const add = (e, score, kind) => {
    const text = words(e);
    if (!text || text.length > 120 || !shown(e)) return;
    // Text that changes every time (order numbers, dates, addresses) makes a check that fails tomorrow.
    if (kind === 'text' && PRIVATE.test(text)) score -= 40;
    found.push({ e, score, kind, text });
  };
  document.querySelectorAll('[role=alert],[role=status],[aria-live=polite],[aria-live=assertive]').forEach((e) => add(e, 80, 'text'));
  document.querySelectorAll('h1,h2,h3,p,div,span,strong,li').forEach((e) => { if (e.children.length <= 1 && SUCCESS.test(words(e))) add(e, /^H/.test(e.tagName) ? 95 : 85, 'text'); });
  document.querySelectorAll('h1').forEach((e) => add(e, 70, 'text'));
  document.querySelectorAll('h2').forEach((e) => add(e, 45, 'text'));
  document.querySelectorAll('a,button').forEach((e) => { if (LEAVE.test(words(e))) add(e, 75, 'visible'); });
  const seen = new Set();
  return found.sort((a, b) => b.score - a.score).filter((f) => f.score > 0 && !seen.has(f.text) && seen.add(f.text)).slice(0, 8)
    .map((f) => ({ kind: f.kind, text: f.text, target: rp.describeForCheck(f.e) })).filter((f) => f.target);
})()`;

const originOf = (u: string) => { try { const o = new URL(u).origin; return o === 'null' ? undefined : o; } catch { return undefined; } };

/** Address-bar style transitions (Chromium's PAGE_TRANSITION_* core types). */
const BROWSER_UI_TRANSITIONS = new Set(['typed', 'auto_bookmark', 'generated', 'keyword', 'keyword_generated']);

/**
 * A recording session = one isolated BrowserContext + the event pipeline that
 * turns raw DOM events into normalized Actions.
 *
 * Events: 'actions' (Action[]), 'frame' ({data, alias}), 'url', 'pick',
 *         'fileChooser', 'tabs', 'log', 'closed'
 */
export class RecorderSession extends EventEmitter {
  readonly id = newId('rec');
  /** Saved test this session is recording into, once known. */
  testId?: string;
  context!: BrowserContext;
  actions: Action[] = [];
  mode: RecorderMode = 'record';
  readonly vault = new SecretVault();
  readonly pages = new Map<string, Page>();
  activeAlias = 'page';
  private aliasOf = new WeakMap<Page, string>();
  private pageCounter = 0;
  private queue: Promise<void> = Promise.resolve();
  private cdp?: CDPSession;
  private pendingChoosers = new Map<string, FileChooser>();
  private uploads = new Map<string, string>(); // file name -> server path
  private pendingSignals: ActionSignals = {};
  private expectingNav = false;
  private shotTimer?: NodeJS.Timeout;
  private closed = false;
  /** Alias forced on the next page that opens (re-opening the window after it was closed). */
  private nextAlias?: string;
  /** Live mode: per-tab browser history position, to tell back/forward/typed URLs apart. */
  private navHistory = new WeakMap<Page, { index: number; length: number }>();
  private historyCdp = new WeakMap<Page, CDPSession>();

  constructor(readonly opts: RecorderOptions) {
    super();
    mkdirSync(opts.artifactsDir, { recursive: true });
    mkdirSync(opts.uploadsDir, { recursive: true });
  }

  private get network(): BrowserNetworkPolicy { return this.opts.network ?? browserNetworkFromEnv(); }
  get viewport() { return this.opts.device ? deviceViewport(this.opts.device) : this.opts.viewport ?? { width: 1280, height: 800 }; }
  get device() { return this.opts.device; }
  /** The recording context emulates a touch screen. */
  get hasTouch() { return !!this.opts.device; }
  get page(): Page { return this.pages.get(this.activeAlias)!; }
  get live() { return !!this.opts.live; }

  async start(url?: string) {
    const browser = await getBrowser({ headed: this.live });
    const emulation = this.opts.device ? deviceContextOptions(this.opts.device) : { viewport: this.viewport };
    this.context = await browser.newContext({ ...emulation, acceptDownloads: true });
    await guardContext(this.context, this.network);
    await this.context.exposeBinding('__rp_emit', (source, ev: RawEvent) => {
      // serialize: preserves event order and lets async enrichment finish in order
      this.queue = this.queue.then(() => this.onRawEvent(source.frame, source.page, ev)).catch((e) => this.log('error', String(e)));
    });
    await this.context.exposeBinding('__rp_state', () => this.mode);
    await this.context.addInitScript({ content: INJECTED });
    this.context.on('page', (p) => this.attachPage(p));
    const first = await this.context.newPage();
    if (url) await this.navigate(url);
    return first;
  }

  private attachPage(p: Page) {
    const reopened = this.nextAlias;
    this.nextAlias = undefined;
    const alias = reopened ?? (this.pageCounter === 0 ? 'page' : `page${this.pageCounter}`);
    if (!reopened) this.pageCounter++;
    this.pages.set(alias, p);
    this.aliasOf.set(p, alias);
    if (this.live) void this.trackHistory(p);
    if (reopened) {
      void this.switchTab(alias, false);
    } else if (this.pageCounter > 1) {
      // A new tab opened while recording: attribute it to the action that caused it.
      this.attachSignal({ popup: alias }, 3000);
      this.log('info', `New tab opened: ${alias}`);
      void this.switchTab(alias, false);
    }
    p.on('framenavigated', (f) => {
      if (f !== p.mainFrame()) return;
      if (alias === this.activeAlias) this.emit('url', f.url());
      const expecting = this.expectingNav;
      if (this.live) { void this.onLiveNavigation(p, f.url(), expecting); return; }
      if (!expecting) this.attachSignal({ navigation: { url: f.url() } }, 2000, false, (a) => a.type !== 'navigate');
    });
    p.on('dialog', async (d) => {
      const signal = { type: d.type(), message: d.message(), response: 'accept' as const, promptText: d.type() === 'prompt' ? d.defaultValue() : undefined };
      // Accept first: an open dialog blocks the page (and our selector verification).
      await d.accept(signal.promptText).catch(() => {});
      this.attachSignal({ dialog: signal }, 2000);
      this.log('info', `Dialog (${d.type()}): ${d.message()} -> accepted`);
    });
    p.on('download', (dl) => {
      this.attachSignal({ download: { suggestedFilename: dl.suggestedFilename() } }, 5000, false);
      this.log('info', `Download: ${dl.suggestedFilename()}`);
    });
    p.on('filechooser', (fc) => {
      const id = newId('fc');
      this.pendingChoosers.set(id, fc);
      this.emit('fileChooser', { id, multiple: fc.isMultiple() });
    });
    p.on('pageerror', (e) => this.log('warn', `[${alias}] page error: ${e.message}`));
    p.on('close', () => {
      if (this.pages.get(alias) === p) this.pages.delete(alias);
      if (this.activeAlias === alias) {
        const next = [...this.pages.keys()][0];
        if (next && !this.closed) void this.switchTab(next, false);
      }
      if (this.live && !this.closed && this.pages.size === 0) {
        this.log('warn', 'The live browser window was closed. Press Stop to save the recording, or enter a URL to open the window again.');
        this.emit('windowClosed');
      }
      this.emitTabs();
    });
    this.emitTabs();
  }

  /**
   * Attribute a side-effect (popup, dialog, download, navigation) to the action
   * that caused it. Runs after the event queue drains, because the causing DOM
   * event is always sent before the side-effect but may still be enriching.
   * If no action qualifies yet, the signal is parked for the next action.
   */
  private attachSignal(patch: ActionSignals, windowMs: number, park = true, accept: (a: Action) => boolean = () => true) {
    const at = Date.now();
    this.queue = this.queue.then(() => {
      if (this.mode !== 'record' && this.mode !== 'off') return;
      const last = this.actions[this.actions.length - 1];
      const key = Object.keys(patch)[0] as keyof ActionSignals;
      if (last && at - last.timestamp < windowMs && at >= last.timestamp - 50 && !last.signals?.[key] && accept(last)) {
        last.signals = { ...last.signals, ...patch };
        this.emitActions();
      } else if (park) {
        this.pendingSignals = { ...this.pendingSignals, ...patch };
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Live browser window: navigation done with the browser's own UI
  // ---------------------------------------------------------------------------
  private async trackHistory(p: Page) {
    try {
      const cdp = await this.context.newCDPSession(p);
      this.historyCdp.set(p, cdp);
      const h = await cdp.send('Page.getNavigationHistory');
      if (!this.navHistory.has(p)) this.navHistory.set(p, { index: h.currentIndex, length: h.entries.length });
    } catch { /* page closed */ }
  }

  /**
   * In a live window the user can type a URL, go back/forward or reload with the
   * browser's own controls; none of those produce DOM events. Chromium's
   * navigation history tells them apart from link clicks and redirects:
   * back/forward move the history index without adding entries, and address-bar
   * navigations carry a 'typed'-like transition type.
   */
  /**
   * Navigation history of a tab. A CDP session can stop being attached to the
   * page when Chromium swaps the renderer during a navigation ("Not attached to
   * an active page"); a fresh session is opened and the call retried once, so a
   * busy machine does not lose (or misclassify) back/forward/typed navigations.
   */
  private async navigationHistory(p: Page) {
    const cdp = this.historyCdp.get(p);
    if (!cdp) return undefined;
    try {
      return await cdp.send('Page.getNavigationHistory');
    } catch (e) {
      if (p.isClosed()) throw e;
      void cdp.detach().catch(() => {});
      const fresh = await this.context.newCDPSession(p);
      this.historyCdp.set(p, fresh);
      return await fresh.send('Page.getNavigationHistory');
    }
  }

  private async onLiveNavigation(p: Page, url: string, expecting: boolean) {
    let kind: 'navigate' | 'goBack' | 'goForward' | 'reload' | null = null;
    if (this.historyCdp.has(p)) {
      try {
        const h = (await this.navigationHistory(p))!;
        const prev = this.navHistory.get(p);
        const entry = h.entries[h.currentIndex];
        this.navHistory.set(p, { index: h.currentIndex, length: h.entries.length });
        if (prev && h.entries.length === prev.length && h.currentIndex === prev.index - 1) kind = 'goBack';
        else if (prev && h.entries.length === prev.length && h.currentIndex === prev.index + 1) kind = 'goForward';
        else if (entry?.transitionType === 'reload' && prev && h.currentIndex === prev.index) kind = 'reload';
        else if (entry && BROWSER_UI_TRANSITIONS.has(entry.transitionType) && h.currentIndex !== prev?.index) kind = 'navigate';
      } catch { /* page closed meanwhile */ }
    }
    if (expecting) return; // started from the studio, which records the step itself
    const alias = this.aliasOf.get(p) ?? this.activeAlias;
    if (!kind || p.isClosed()) {
      this.attachSignal({ navigation: { url } }, 2000, false, (a) => a.type !== 'navigate');
      return;
    }
    this.queue = this.queue.then(() => {
      if (this.mode !== 'record' || this.closed) return;
      const base = { id: newId('step'), timestamp: Date.now(), pageAlias: alias, metadata: { url } };
      this.push(kind === 'navigate' ? { ...base, type: 'navigate', url } : { ...base, type: kind! });
      this.log('info', `Recorded browser ${kind === 'navigate' ? `navigation to ${url}` : kind}`);
    });
  }

  // ---------------------------------------------------------------------------
  // Raw event → normalized action
  // ---------------------------------------------------------------------------
  private async framePath(frame: Frame): Promise<FrameHop[] | undefined> {
    const hops: FrameHop[] = [];
    for (let f: Frame | null = frame; f && f.parentFrame(); f = f.parentFrame()) {
      const el = await f.frameElement();
      const desc = (await el.evaluate((e) => (window as any).__rp?.describe(e)).catch(() => null)) as ElementTarget | null;
      hops.unshift({ selectors: desc?.selectors ?? [], url: f.url(), name: f.name() || undefined });
    }
    return hops.length ? hops : undefined;
  }

  /**
   * Cross-check browser-side candidates with Playwright's own selector engines
   * (accessible-name rules differ in edge cases). A primary that Playwright does
   * not resolve uniquely is demoted below the first candidate that it does.
   * If nothing resolves any more (the action already navigated away), the
   * browser-side ranking is kept.
   */
  private async verify(frame: Frame, t: Omit<ElementTarget, 'framePath'>) {
    if (frame.isDetached() || !t.selectors.length) return;
    const counts = await Promise.all(t.selectors.map((sel) => buildLocator(frame, sel).count().catch(() => 0)));
    t.selectors.forEach((sel, i) => { sel.verified = counts[i] === 1; });
    if (counts[0] === 1 || !counts.some((c) => c === 1)) return;
    // Stable partition: Playwright-verified candidates first (keeping score order), then the rest.
    t.selectors.forEach((sel, i) => { if (counts[i] !== 1) sel.notes = [...(sel.notes ?? []), `Playwright matched ${counts[i]} element(s) at record time; demoted`]; });
    const ranked = [...t.selectors.filter((sel) => sel.verified), ...t.selectors.filter((sel) => !sel.verified)];
    t.selectors.splice(0, t.selectors.length, ...ranked);
  }

  private async enrich(frame: Frame, t?: Omit<ElementTarget, 'framePath'>, verify = true): Promise<ElementTarget | undefined> {
    if (!t) return undefined;
    if (verify) await this.verify(frame, t);
    const framePath = await this.framePath(frame);
    return framePath ? { ...t, framePath } : t;
  }

  private async onRawEvent(frame: Frame, page: Page, ev: RawEvent) {
    if (this.closed) return;
    const alias = this.aliasOf.get(page) ?? 'page';
    // In a live window the user can switch tabs with the browser's own tab strip, which
    // the page cannot observe. Their first interaction in another tab makes it the active one.
    if (this.live && alias !== this.activeAlias && this.pages.get(alias) === page) await this.switchTab(alias, true, false);
    // Keystrokes into the same field are merged: verify only the first one.
    const last = this.actions[this.actions.length - 1];
    const merging = ev.kind === 'fill' && last?.type === 'fill' && !!ev.target && JSON.stringify(last.target?.selectors.map((x) => [x.strategy, x.value])) === JSON.stringify(ev.target.selectors.map((x) => [x.strategy, x.value]));
    const target = merging ? last!.target : await this.enrich(frame, ev.target);
    if (ev.kind === 'pick') {
      this.emit('pick', { target, snapshot: ev.snapshot, url: ev.url, pageAlias: alias });
      return;
    }
    if (this.mode !== 'record') return;
    if (ev.kind === 'selectOpen') {
      // A live window shows the native dropdown; its 'change' is recorded as usual.
      if (this.live) return;
      this.emit('selectOpen', { target, options: ev.options, multiple: ev.multiple, pageAlias: alias });
      return;
    }
    const destination = ev.kind === 'dragTo' ? await this.enrich(frame, ev.destination) : undefined;
    const converted = rawEventToAction(ev, { pageAlias: alias, target, destination, uploadPath: (f) => this.uploads.get(f) });
    if (!converted) { this.log('warn', `Unknown raw event ${ev.kind}`); return; }
    if (converted.secret && this.opts.secrets !== 'never') this.vault.set(converted.secret.name, converted.secret.value, originOf(frame.url()));
    this.push(converted.action);
  }

  /**
   * The recorded form of an element somebody other than the page's user picked
   * (the test-writing agent): the same ranked, Playwright-verified selectors a
   * click there would have recorded.
   */
  async describeElement(frame: Frame, loc: Locator, forCheck = false): Promise<ElementTarget | undefined> {
    const raw = await loc.evaluate((el, check) => { const rp = (window as any).__rp; return check ? rp?.describeForCheck(el) : rp?.describe(el); }, forCheck).catch(() => undefined) as ElementTarget | undefined;
    return this.enrich(frame, raw);
  }

  /**
   * What on the page would tell a person that the thing they just did worked:
   * messages, words like "thank you", the main heading, a sign-out link.
   */
  async checkIdeas(max = 5): Promise<CheckIdea[]> {
    const page = this.page;
    if (!page) return [];
    const raw = await page.evaluate(CHECK_IDEAS).catch(() => []) as Array<{ kind: CheckIdea['kind']; text: string; target: Omit<ElementTarget, 'framePath'> }>;
    const out: CheckIdea[] = [];
    for (const r of raw.slice(0, max)) {
      const target = await this.enrich(page.mainFrame(), r.target);
      if (target) out.push({ kind: r.kind, text: r.text, target, pageAlias: this.activeAlias });
    }
    return out;
  }

  /** Waits until side effects seen so far (new tabs, dialogs, downloads) are attached to their steps. */
  settled(): Promise<void> { return this.queue; }

  /** Merge rules that turn a stream of DOM events into intent-level steps. */
  private push(a: Action) {
    if (Object.keys(this.pendingSignals).length) { a.signals = { ...this.pendingSignals, ...a.signals }; this.pendingSignals = {}; }
    const { action, shot } = mergeAction(this.actions, a);
    this.emitActions();
    if (shot) this.scheduleShot(action);
  }

  private scheduleShot(a: Action) {
    if (this.opts.screenshots === false) return;
    clearTimeout(this.shotTimer);
    this.shotTimer = setTimeout(async () => {
      const page = this.pages.get(a.pageAlias);
      if (!page || this.closed) return;
      const file = `${this.id}-${a.id}.jpg`;
      try {
        await page.screenshot({ path: path.join(this.opts.artifactsDir, file), type: 'jpeg', quality: 45, timeout: 3000 });
        a.metadata.screenshot = file;
        this.emitActions();
      } catch { /* page navigating / closed */ }
    }, 400);
  }

  // ---------------------------------------------------------------------------
  // Commands from the studio
  // ---------------------------------------------------------------------------
  async navigate(url: string) {
    if (!/^[a-zA-Z][\w+.-]*:/.test(url)) url = 'https://' + url;
    assertNavigable(url, { allowAboutBlank: true, network: this.network });
    if (!this.page) {
      // Live window closed by the user: open a fresh one that continues as the main tab.
      if (!this.live || this.closed) throw new Error('No open tab');
      this.nextAlias = this.activeAlias;
      await this.context.newPage();
    }
    await this.queue; // what was done on the page so far comes before leaving it
    const page = this.page;
    this.expectingNav = true;
    try {
      if (this.mode === 'record') this.push({ id: newId('step'), type: 'navigate', url, timestamp: Date.now(), pageAlias: this.activeAlias, metadata: { url } });
      await page.goto(url, { waitUntil: 'domcontentloaded' }).catch((e) => this.log('error', `Navigation failed: ${e.message}`));
    } finally { this.expectingNav = false; }
  }

  async history(kind: 'goBack' | 'goForward' | 'reload') {
    await this.queue; // as in navigate()
    const page = this.page;
    this.expectingNav = true;
    try {
      if (this.mode === 'record') this.push({ id: newId('step'), type: kind, timestamp: Date.now(), pageAlias: this.activeAlias, metadata: { url: page.url() } });
      if (kind === 'goBack') await page.goBack({ waitUntil: 'domcontentloaded' });
      else if (kind === 'goForward') await page.goForward({ waitUntil: 'domcontentloaded' });
      else await page.reload({ waitUntil: 'domcontentloaded' });
    } catch (e) { this.log('warn', String(e)); } finally { this.expectingNav = false; }
  }

  async setMode(mode: RecorderMode) {
    this.mode = mode;
    for (const p of this.pages.values()) {
      for (const f of p.frames()) await f.evaluate((m) => (window as any).__rp?.setMode(m), mode).catch(() => {});
    }
    this.emit('mode', mode);
  }

  /**
   * @param userInitiated record a switchTab step (true when the user picked a tab).
   * @param focus bring the tab to the front (false when the user already did, in the live window).
   */
  async switchTab(alias: string, userInitiated = true, focus = true) {
    const p = this.pages.get(alias);
    if (!p || this.closed) return;
    const prev = this.activeAlias;
    this.activeAlias = alias;
    if (userInitiated && prev !== alias && this.mode === 'record') {
      this.push({ id: newId('step'), type: 'switchTab', timestamp: Date.now(), pageAlias: alias, metadata: { url: p.url() } });
    }
    if (focus) await p.bringToFront().catch(() => {});
    await this.startScreencast();
    this.emit('url', p.url());
    this.emitTabs();
  }

  addAction(a: Action, index?: number) {
    if (index === undefined) this.actions.push(a); else this.actions.splice(index, 0, a);
    this.emitActions();
  }

  /**
   * Option chosen in the studio's own dropdown overlay. Playwright's selectOption
   * dispatches untrusted events which the recorder ignores, so the step is
   * recorded here explicitly.
   */
  async chooseOption(target: ElementTarget, values: string[], pageAlias = this.activeAlias) {
    const page = this.pages.get(pageAlias);
    if (!page) throw new Error('Tab closed');
    const loc = buildLocator(frameRoot(page, target.framePath), target.selectors[0]);
    const chosen = await loc.selectOption(values);
    const labels = await loc.evaluate((el: HTMLSelectElement) => [...el.selectedOptions].map((o) => (o.label || o.textContent || '').trim()));
    if (this.mode === 'record') {
      this.push({ id: newId('step'), type: 'select', target, values: chosen, labels, timestamp: Date.now(), pageAlias, metadata: { url: page.url(), title: await page.title() } });
    }
  }

  registerUpload(name: string, serverPath: string) { this.uploads.set(name, serverPath); }

  async resolveFileChooser(id: string, files: { name: string; path: string }[]) {
    const fc = this.pendingChoosers.get(id);
    if (!fc) throw new Error('File chooser expired');
    this.pendingChoosers.delete(id);
    for (const f of files) this.registerUpload(f.name, f.path);
    await fc.setFiles(files.map((f) => f.path));
  }

  // ---------------------------------------------------------------------------
  // Live view: CDP screencast out, synthetic-but-trusted input in
  // ---------------------------------------------------------------------------
  async startScreencast() {
    if (this.opts.screencast === false) return;
    if (this.cdp) { await this.cdp.send('Page.stopScreencast').catch(() => {}); await this.cdp.detach().catch(() => {}); }
    const alias = this.activeAlias;
    const page = this.page;
    const cdp = await this.context.newCDPSession(page);
    this.cdp = cdp;
    cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number }) => {
      this.emit('frame', { data: f.data, alias });
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: this.viewport.width, maxHeight: this.viewport.height, everyNthFrame: 1 });
  }

  private inputQueue: Promise<void> = Promise.resolve();

  /** Input from the live view. Serialized so key/mouse order is preserved exactly. */
  input(ev: InputEvent): Promise<void> {
    this.inputQueue = this.inputQueue.then(() => this.dispatchInput(ev)).catch((e) => this.log('warn', `input failed: ${(e as Error).message}`));
    return this.inputQueue;
  }

  /** Touch mode: where the (mouse-emulated) finger went down, and where it is now. */
  private finger?: { start: Point; last: Point };

  private async dispatchInput(ev: InputEvent) {
    const page = this.page;
    if (!page) return;
    if (this.hasTouch && (ev.type === 'mousedown' || ev.type === 'mouseup' || ev.type === 'mousemove') && (ev.button ?? 'left') === 'left') {
      await this.dispatchTouch(page, ev);
      return;
    }
    switch (ev.type) {
      case 'mousemove': await page.mouse.move(ev.x, ev.y); break;
      case 'mousedown': await page.mouse.move(ev.x, ev.y); await page.mouse.down({ button: ev.button ?? 'left', clickCount: ev.clickCount ?? 1 }); break;
      case 'mouseup': await page.mouse.move(ev.x, ev.y); await page.mouse.up({ button: ev.button ?? 'left', clickCount: ev.clickCount ?? 1 }); break;
      case 'wheel': await page.mouse.move(ev.x, ev.y); await page.mouse.wheel(ev.deltaX ?? 0, ev.deltaY ?? 0); break;
      case 'keydown': await page.keyboard.down(ev.key); break;
      case 'keyup': await page.keyboard.up(ev.key); break;
      case 'text': await page.keyboard.insertText(ev.text); break;
    }
  }

  /**
   * A touch device gets touch input: mouse down + up in place = tap, mouse down,
   * move, up = a finger drag (a swipe, or a scroll when the page pans). Sent as
   * real CDP touch events, so the page sees trusted touch/pointer events with
   * pointerType "touch", exactly as on a phone.
   */
  private async dispatchTouch(page: Page, ev: Extract<InputEvent, { type: 'mousedown' | 'mouseup' | 'mousemove' }>) {
    const at = { x: ev.x, y: ev.y };
    if (ev.type === 'mousedown') { this.finger = { start: at, last: at }; return; }
    if (ev.type === 'mousemove') { if (this.finger) this.finger.last = at; return; }
    const f = this.finger;
    this.finger = undefined;
    if (!f) return;
    if (!classifySwipe(f.start, at, 10)) await page.touchscreen.tap(f.start.x, f.start.y);
    else await touchDrag(page, f.start, at, 250);
  }

  // ---------------------------------------------------------------------------
  private emitActions() { this.emit('actions', this.actions); }
  private emitTabs() { this.emit('tabs', { tabs: [...this.pages.entries()].map(([alias, p]) => ({ alias, url: p.url() })), active: this.activeAlias }); }
  log(level: 'info' | 'warn' | 'error', message: string) { this.emit('log', { ts: Date.now(), level, message }); }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.shotTimer);
    await this.queue.catch(() => {});
    await this.context?.close().catch(() => {});
    this.emit('closed');
  }
}

export type InputEvent =
  | { type: 'mousemove' | 'mousedown' | 'mouseup'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'wheel'; x: number; y: number; deltaX?: number; deltaY?: number }
  | { type: 'keydown' | 'keyup'; key: string }
  | { type: 'text'; text: string };
