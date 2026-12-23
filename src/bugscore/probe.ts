import type { BrowserContext, Page, Request, Response } from 'playwright';
import { assertRequestAllowed, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import { endpointOf, plant, type Bug } from './mutate.js';

/** Lets a caller watch a replay from inside its browser context (see ReplayDeps.probe). */
export interface ReplayProbe {
  /** Before the first page opens, and before the test's own network rules, which therefore win. */
  attach(ctx: BrowserContext, network: BrowserNetworkPolicy): Promise<void>;
  /** After each step, whether it passed or not. */
  afterStep(page: Page, index: number): Promise<void>;
}

const MAX_BODY = 1_000_000;
const SETTLE_MS = 1500;
const LONG_POLL_MS = 1000;
const isData = (r: Request) => r.resourceType() === 'xhr' || r.resourceType() === 'fetch';
const isJson = (type: string | undefined) => /[/+]json\b/i.test(type ?? '');

/** Everything a person can read on the page: text, form values and shadow DOM, one entry per line. */
const READ_PAGE = `(() => {
  const out = [];
  const read = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) { for (const c of el.shadowRoot.children) if (c.innerText) out.push(c.innerText); read(el.shadowRoot); }
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(password|hidden|file)$/.test(el.type) && el.getClientRects().length) {
        out.push(/^(checkbox|radio)$/.test(el.type) ? (el.name || el.id || el.type) + (el.checked ? ' is on' : ' is off') : el.tagName === 'SELECT' ? (el.selectedOptions[0]?.text ?? '') : el.value);
      }
    }
  };
  if (document.body) { out.push(document.body.innerText); read(document); }
  return out.join('\\n').slice(0, 200000);
})()`;

// Clocks change between runs without any bug.
const line = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, '(time)');

/** Reads what the page shows after each step, once it has stopped changing. */
export class PageWatcher implements ReplayProbe {
  /** Lines on the page after each step, by step index. */
  readonly shown = new Map<number, Set<string>>();
  private open = new Map<Request, number>();

  async attach(ctx: BrowserContext, _network: BrowserNetworkPolicy): Promise<void> {
    const done = (r: Request) => { this.open.delete(r); };
    ctx.on('request', (r) => { if (isData(r)) this.open.set(r, Date.now()); });
    ctx.on('requestfinished', done);
    ctx.on('requestfailed', done);
  }

  private busy() { const now = Date.now(); return [...this.open.values()].some((at) => now - at < LONG_POLL_MS); }

  async afterStep(page: Page, index: number): Promise<void> {
    const until = Date.now() + SETTLE_MS;
    let last: string | undefined;
    while (!page.isClosed()) {
      const text = (await Promise.all(page.frames().map((f) => f.evaluate(READ_PAGE).then(String, () => undefined))));
      const now = text[0] === undefined ? undefined : text.filter((t) => t !== undefined).join('\n');
      if (now !== undefined && ((now === last && !this.busy()) || Date.now() >= until)) { last = now; break; }
      last = now;
      if (Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (last !== undefined) this.shown.set(index, new Set(last.split('\n').map(line).filter(Boolean)));
  }
}

/** Also keeps the JSON answers the page received, to know what can be broken. */
export class Recorder extends PageWatcher {
  readonly answers = new Map<string, unknown[]>();
  private reading = new Set<Promise<void>>();

  override async attach(ctx: BrowserContext, network: BrowserNetworkPolicy): Promise<void> {
    await super.attach(ctx, network);
    ctx.on('response', (res) => {
      const p = this.keep(res).catch(() => { /* page closed, or no body */ }).finally(() => this.reading.delete(p));
      this.reading.add(p);
    });
  }

  private async keep(res: Response) {
    const req = res.request();
    if (!isData(req) || !res.ok() || !isJson(res.headers()['content-type'])) return;
    const body = await res.body();
    if (body.length > MAX_BODY) return;
    const key = endpointOf(req.method(), req.url(), req.postData());
    const list = this.answers.get(key) ?? [];
    if (list.length < 5) { list.push(JSON.parse(body.toString('utf8'))); this.answers.set(key, list); }
  }

  override async afterStep(page: Page, index: number): Promise<void> {
    await super.afterStep(page, index);
    await Promise.race([Promise.all(this.reading), new Promise((r) => setTimeout(r, SETTLE_MS))]);
  }
}

/** Plants one bug in every matching answer. Only this browser sees it: the server is never changed by it. */
export class BugPlanter extends PageWatcher {
  /** Answers the bug was put into. */
  hits = 0;
  constructor(readonly bug: Bug) { super(); }

  override async attach(ctx: BrowserContext, network: BrowserNetworkPolicy): Promise<void> {
    await super.attach(ctx, network);
    await ctx.route('**/*', async (route, req) => {
      if (!isData(req) || !/^https?:/.test(req.url()) || endpointOf(req.method(), req.url(), req.postData()) !== this.bug.endpoint) return route.fallback();
      try {
        if (this.bug.kind === 'error') {
          this.hits++;
          const origin = req.headers().origin;
          return await route.fulfill({
            status: 500, contentType: 'application/json', body: '{"error":"Internal Server Error"}',
            headers: origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {},
          });
        }
        // This request leaves from here, not from the browser, so it gets the same network check as API steps.
        await assertRequestAllowed(req.url(), network);
        const res = await route.fetch({ maxRedirects: network.mode === 'public' ? 0 : 20 });
        const body = await res.body();
        let broken: { json: unknown } | undefined;
        if (res.ok() && isJson(res.headers()['content-type']) && body.length <= MAX_BODY) {
          try { broken = plant(JSON.parse(body.toString('utf8')), this.bug); } catch { /* not JSON after all */ }
        }
        if (broken) this.hits++;
        return await route.fulfill({ response: res, body: broken ? JSON.stringify(broken.json) : body });
      } catch { await route.abort().catch(() => { /* page closed mid-request */ }); }
    });
  }
}
