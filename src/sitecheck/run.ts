import path from 'node:path';
import { mkdirSync } from 'node:fs';
import type { BrowserContext, Page } from 'playwright';
import { getBrowser } from '../recorder/browser.js';
import { guardContext, type BrowserNetworkPolicy } from '../net/browserGuard.js';
import { assertNavigable } from '../net/navigation.js';
import { isPrivateAddress } from '../net/address.js';
import { axe } from '../a11y/scan.js';
import { SITE_CHECK_LIMITS as L, sortFindings, type FindingLevel, type SiteCheck, type SiteFinding, type SitePage } from './types.js';

export class SiteAddressError extends Error {}

/** Turns what a person types into an address: "example.com" is fine. */
export function siteAddress(raw: unknown, network: BrowserNetworkPolicy): { url: string; guessedHttps: boolean } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new SiteAddressError('Type the address of the website, for example example.com');
  if (text.length > 2000 || /\s/.test(text)) throw new SiteAddressError('That does not look like a website address. Try something like example.com');
  const typed = /^https?:\/\//i.test(text);
  if (!typed && /^[a-z][\w+.-]*:(?!\d)/i.test(text)) throw new SiteAddressError('Only website addresses can be checked (they start with http or https)');
  const local = /^(localhost|127\.|\[::1\])/i.test(text);
  let u: URL;
  try { u = new URL(typed ? text : `${local ? 'http' : 'https'}://${text}`); } catch { throw new SiteAddressError('That does not look like a website address. Try something like example.com'); }
  if (u.username || u.password) throw new SiteAddressError('Leave the user name and password out of the address');
  if (!u.hostname.includes('.') && !u.hostname.startsWith('[') && u.hostname !== 'localhost') throw new SiteAddressError(`“${text}” is missing its ending, like .com or .org`);
  assertNavigable(u.href, { network });
  return { url: u.href, guessedHttps: !typed && !local };
}

const bare = (h: string) => h.replace(/^www\./, '');
const sameSite = (a: string, b: string) => { try { const x = new URL(a), y = new URL(b); return bare(x.hostname) === bare(y.hostname) && x.port === y.port; } catch { return false; } };
const keyOf = (u: string) => { const x = new URL(u); x.hash = ''; return x.href.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''); };

/**
 * Links that may do something when opened, even with a plain visit. Badly
 * built sites delete or sign out on a link, so these are never touched.
 */
const RISKY = /log-?_?(out|off)|sign-?_?(out|off)|delete|remove|destroy|unsubscribe|opt-?out|cancel|deactivate|add-?_?to-?_?(cart|basket|wishlist)|(cart|basket)[/_-]?add|checkout|[?&](action|do|cmd|confirm|approve|token)=/i;
const FILE = /\.(pdf|zip|gz|dmg|exe|msi|docx?|xlsx?|pptx?|csv|mp[34]|mov|avi|jpe?g|png|gif|webp|svg|ics|xml|json|rss)$/i;

export interface FoundLink { href: string; text: string; nofollow: boolean; download: boolean }
/** Whether the check-up may follow a link by itself. */
export function mayFollow(l: FoundLink): boolean {
  return /^https?:/i.test(l.href) && !l.nofollow && !l.download && !RISKY.test(l.href) && !RISKY.test(l.text.replace(/\s+/g, '-'));
}

/** Accessibility rules an ordinary person can picture, in their words. */
const A11Y: Record<string, { level: FindingLevel; title: string; why: string; next: string }> = {
  'image-alt': { level: 'tip', title: 'Pictures without a description', why: 'Blind visitors, and search engines, cannot tell what the picture shows.', next: 'Add a short description (“alt text”) to each picture.' },
  label: { level: 'fix', title: 'Form boxes without a label', why: 'People using a screen reader do not know what to type.', next: 'Give every box a label that says what belongs in it.' },
  'button-name': { level: 'fix', title: 'Buttons without a name', why: 'A screen reader only says “button”, so nobody knows what it does.', next: 'Give each button a text or a hidden name.' },
  'link-name': { level: 'fix', title: 'Links without a name', why: 'A screen reader only says “link”, so nobody knows where it goes.', next: 'Give each link a text or a hidden name.' },
  'color-contrast': { level: 'tip', title: 'Text that is hard to read', why: 'The colour is too close to the background, which is hard on a phone outside or with weak eyesight.', next: 'Make the text darker or the background lighter.' },
  'html-has-lang': { level: 'tip', title: 'The page does not say which language it is in', why: 'Screen readers may read it with the wrong pronunciation, and browsers may offer a wrong translation.', next: 'Set the language in the site’s settings.' },
  'document-title': { level: 'fix', title: 'Pages without a title', why: 'The browser tab and search results have nothing to show.', next: 'Give every page a short title.' },
};

export interface SiteCheckOptions {
  network: BrowserNetworkPolicy;
  artifactsDir: string;
  signal: AbortSignal;
  /** Called whenever there is something new to show. */
  onChange: (c: SiteCheck) => void;
  guessedHttps?: boolean;
  now?: () => Date;
}

/**
 * Visits up to eight pages of one site, one at a time, the way a visitor
 * would. It only opens pages and looks: it never clicks, types or sends a form.
 */
export async function runSiteCheck(c: SiteCheck, o: SiteCheckOptions): Promise<SiteCheck> {
  const deadline = Date.now() + L.totalMs;
  const now = o.now?.() ?? new Date();
  const over = () => o.signal.aborted || Date.now() > deadline;
  const say = (doing: string) => { c.doing = doing; o.onChange(c); };
  const found = new Map<string, SiteFinding>();
  const seen = new Set<string>();
  const add = (f: Omit<SiteFinding, 'places' | 'count'>, page: string, what?: string) => {
    const same = `${f.kind}|${what ?? page}`;
    if (seen.has(same)) return; // the same broken logo on every page is one problem
    seen.add(same);
    const e = found.get(f.kind) ?? { ...f, places: [], count: 0 };
    e.count++;
    if (e.places.length < L.places) e.places.push({ page, ...(what ? { what: what.slice(0, 300) } : {}) });
    found.set(f.kind, e);
    c.findings = sortFindings([...found.values()]);
  };

  let ctx: BrowserContext | undefined;
  const onAbort = () => { void ctx?.close().catch(() => {}); };
  o.signal.addEventListener('abort', onAbort, { once: true });
  try {
    say('Opening the website');
    ctx = await (await getBrowser()).newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: false, serviceWorkers: 'block' });
    await guardContext(ctx, o.network);
    // The TypeScript runner wraps named helpers in __name(...), which does not exist in the page.
    await ctx.addInitScript('globalThis.__name ??= (f) => f;');
    const queue: Array<{ url: string; from?: string; text?: string }> = [{ url: c.url }];
    const queued = new Set([keyOf(c.url)]);
    const extra = new Map<string, { url: string; from: string; text: string }>();
    let last: Page | undefined;
    let home = c.url;

    while (queue.length && c.pages.length < L.pages && !over()) {
      const next = queue.shift()!;
      const first = !next.from;
      if (!first) say(`Looking at page ${c.pages.length + 1}`);
      const page = await ctx.newPage();
      const errors: string[] = [];
      const failed: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message.split('\n')[0]));
      page.on('response', (r) => {
        const type = r.request().resourceType();
        if (r.status() >= 400 && ['script', 'stylesheet', 'font', 'xhr', 'fetch'].includes(type) && sameSite(r.url(), c.url) && ![401, 403, 429].includes(r.status())) failed.push(r.url());
      });
      const t0 = Date.now();
      let res = null;
      let problem: string | undefined;
      const open = (u: string) => page.goto(u, { waitUntil: 'load', timeout: Math.min(L.pageMs, Math.max(1000, deadline - Date.now())) });
      try { res = await open(next.url); } catch (e) {
        problem = (e as Error).message;
        // Typed without https and the site has none: look at it anyway, and say so below.
        if (first && o.guessedHttps && /ERR_(CONNECTION_REFUSED|SSL|CONNECTION_CLOSED|CONNECTION_RESET)/.test(problem) && !over()) {
          try { res = await open(next.url.replace(/^https:/, 'http:')); problem = undefined; c.url = next.url.replace(/^https:/, 'http:'); } catch { /* keep the first problem */ }
        }
      }
      if (o.signal.aborted) break;
      const loadMs = Date.now() - t0;
      if (problem && /Timeout/.test(problem) && page.url() !== 'about:blank') {
        add({ kind: 'never-finishes', level: 'fix', title: 'Pages that do not finish loading', why: `After ${Math.round(loadMs / 1000)} seconds something was still loading. Many visitors leave long before that.`, next: 'Ask whoever looks after the site which part of the page is so slow.' }, next.url);
        problem = undefined;
      }
      if (problem) {
        if (first) { siteDown(problem, next.url, add); await page.close(); break; }
        // Downloads and odd links end here; only a real dead end is reported.
        if (/ERR_(NAME_NOT_RESOLVED|CONNECTION|EMPTY_RESPONSE)/.test(problem)) deadLink(next, add);
        await page.close();
        continue;
      }
      const url = page.url();
      const status = res?.status() ?? 200;
      const title = (await page.title().catch(() => '')).slice(0, 200);
      const wall = /just a moment|attention required|access denied|are you (a )?(human|robot)|verify you are|captcha|request blocked/i.test(title);
      if (first && ([401, 403, 429].includes(status) || (status === 503 && wall))) { c.blocked = true; await page.close(); break; }
      if (status >= 400) {
        if (first) add({ kind: 'site-error', level: 'broken', title: status >= 500 ? 'The website shows an error instead of the page' : 'This page does not exist', why: 'Visitors cannot use it at all.', next: status >= 500 ? `Tell whoever hosts the site: it answers with error ${status}.` : 'Check the address. If it is right, the page was moved or deleted.' }, url);
        else if (![401, 403, 429].includes(status)) deadLink(next, add);
        if (first) { c.pages.push({ url, title, loadMs, ...(await shoot(page, c, o)) }); await page.close(); break; }
        await page.close();
        continue;
      }
      if (!first && !sameSite(url, home)) { await page.close(); continue; } // redirected to another website
      if (first) home = url;

      await page.waitForTimeout(400); // late scripts and pictures
      const look = await page.evaluate(() => {
        const visible = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        return {
          images: Array.from(document.images).filter((i) => i.complete && i.naturalWidth === 0 && (i.currentSrc || i.getAttribute('src')) && visible(i)).map((i) => i.currentSrc || i.src).slice(0, 50),
          links: Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]')).filter(visible).slice(0, 400).map((a) => ({ href: a.href, text: (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80), nofollow: /\bnofollow\b/.test(a.rel), download: a.hasAttribute('download') })),
          text: (document.body?.innerText ?? '').slice(0, 200_000),
          password: !!document.querySelector('input[type=password]'),
        };
      }).catch(() => undefined);
      c.pages.push({ url, title, loadMs, ...(await shoot(page, c, o)) });
      last = page;

      if (first && url.startsWith('http:') && !localHost(url)) {
        add({ kind: 'no-https', level: 'fix', title: 'The website is not secure', why: 'Browsers show “Not secure” next to the address, and what visitors type can be read on the way.', next: 'Ask whoever hosts the site to turn on https. It is usually free.' }, url);
      }
      if (loadMs > 4000) add({ kind: 'slow', level: loadMs > 8000 ? 'fix' : 'tip', title: 'Slow pages', why: 'Visitors tend to leave when a page takes more than a few seconds.', next: 'Large pictures are the most common reason. Ask for them to be made smaller.' }, url, `${Math.round(loadMs / 100) / 10} seconds: ${url}`);
      for (const e of [...new Set(errors)].slice(0, 5)) add({ kind: 'script-error', level: 'fix', title: 'Something on the page crashed in the background', why: 'You may not see it, but a button, menu or form may not work because of it.', next: 'Send this to whoever builds the site, with the text below.' }, url, e);
      for (const f of [...new Set(failed)].slice(0, 10)) add({ kind: 'failed-part', level: 'fix', title: 'Parts of the page did not load', why: 'The page may look odd or miss something.', next: 'Send this to whoever builds the site.' }, url, f);
      if (look) {
        for (const i of new Set(look.images)) add({ kind: 'broken-picture', level: 'broken', title: 'Pictures that do not show', why: 'Visitors see an empty box instead.', next: 'Upload the picture again or remove it.' }, url, i);
        for (const t of placeholderText(look.text)) add({ kind: 'unfinished-text', level: 'fix', title: 'Text that looks unfinished', why: 'It looks like a leftover from building the site.', next: 'Replace it with the real text, or remove it.' }, url, t);
        const year = oldYear(look.text, now);
        if (year) add({ kind: 'old-year', level: 'tip', title: 'The copyright year is old', why: 'Visitors may think nobody looks after the site any more.', next: `Change ${year} to ${now.getFullYear()}.` }, home, `© ${year}`);
        for (const l of look.links) {
          if (!sameSite(l.href, home) || !mayFollow(l)) continue;
          const k = keyOf(l.href);
          if (queued.has(k)) continue;
          queued.add(k);
          const item = { url: l.href.split('#')[0], from: url, text: l.text };
          // Opened pages come from the first pages' links, in the order a visitor sees them; the rest is only asked about.
          if (!FILE.test(new URL(l.href).pathname) && queue.length + c.pages.length < L.pages) queue.push(item);
          else if (extra.size < L.links) extra.set(k, item);
        }
      }
      if (!over()) await easyToUse(page, url, add);
      if (!over()) {
        await page.setViewportSize({ width: 390, height: 844 }).catch(() => {});
        const wide = await page.evaluate(() => new Promise<boolean>((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
          const d = document.scrollingElement ?? document.documentElement;
          window.scrollTo(200, 0);
          const moved = window.scrollX > 8;
          window.scrollTo(0, 0);
          done(moved && d.scrollWidth > window.innerWidth + 8);
        })))).catch(() => false);
        Object.assign(c.pages[c.pages.length - 1], await shoot(page, c, o, 'phone'));
        if (wide) add({ kind: 'phone-width', level: 'fix', title: 'Pages that do not fit on a phone', why: 'Visitors on a phone have to push the page sideways to read it.', next: 'Ask whoever builds the site to make these pages fit small screens.' }, url);
      }
      o.onChange(c);
      // Keep one page open: the links are asked about from there.
      for (const p of ctx.pages()) if (p !== last) await p.close().catch(() => {});
    }

    if (last && extra.size && !over()) {
      say('Trying the other links');
      const origin = new URL(last.url()).origin;
      for (const l of extra.values()) {
        if (over()) break;
        if (!l.url.startsWith(`${origin}/`)) continue;
        // From inside the page, so it goes through the same network rules as the page itself.
        const status = await last.evaluate(async (u) => {
          const ask = async (method: string) => { const r = await fetch(u, { method, redirect: 'manual', signal: AbortSignal.timeout(8000) }); void r.body?.cancel(); return r.status; };
          const head = await ask('HEAD');
          return head >= 400 ? ask('GET') : head; // some sites answer HEAD wrongly
        }, l.url).catch(() => undefined);
        if (status === undefined) continue;
        c.linksChecked++;
        if (status === 404 || status === 410 || status >= 500) deadLink(l, add);
      }
    }
    c.cutShort = !o.signal.aborted && Date.now() > deadline;
    c.status = o.signal.aborted ? 'stopped' : 'done';
  } catch (e) {
    c.status = o.signal.aborted ? 'stopped' : 'failed';
    if (!o.signal.aborted) c.error = (e as Error).message.split('\n')[0].slice(0, 300);
  } finally {
    o.signal.removeEventListener('abort', onAbort);
    await ctx?.close().catch(() => {});
  }
  if (!c.cutShort) delete c.cutShort;
  delete c.doing;
  c.finishedAt = Date.now();
  o.onChange(c);
  return c;
}

type Add = (f: Omit<SiteFinding, 'places' | 'count'>, page: string, what?: string) => void;

function localHost(u: string) {
  const h = new URL(u).hostname.replace(/^\[|\]$/g, '');
  return h === 'localhost' || (/^[\d.]+$|:/.test(h) && isPrivateAddress(h));
}

function deadLink(l: { url: string; from?: string; text?: string }, add: Add) {
  add({ kind: 'broken-link', level: 'broken', title: 'Links that lead nowhere', why: 'Visitors who click them get an error page.', next: 'Correct the link, or remove it.' }, l.from ?? l.url, l.text ? `“${l.text}” → ${l.url}` : l.url);
}

function siteDown(problem: string, url: string, add: Add) {
  const kind = 'site-down';
  const level = 'broken' as const;
  if (/ERR_NAME_NOT_RESOLVED/.test(problem)) return add({ kind, level, title: 'There is no website at this address', why: 'Nobody can open it.', next: 'Check the address for typing mistakes. If it is right, the domain name may have expired.' }, url);
  if (/ERR_CERT/.test(problem)) return add({ kind, level, title: 'Browsers warn visitors away from this website', why: 'Its security certificate is not valid, so visitors see a full-page warning first.', next: 'Ask whoever hosts the site to renew the certificate. It has often just expired.' }, url);
  if (/ERR_INTERNET_DISCONNECTED|ERR_PROXY|ERR_TUNNEL/.test(problem)) throw new Error('The computer running healwright cannot reach the internet');
  if (/blocked/i.test(problem)) throw new Error('This healwright is not allowed to open that address');
  return add({ kind, level, title: 'The website does not answer', why: 'Nobody can open it right now.', next: 'Try it yourself in a browser. If it does not load for you either, tell whoever hosts it.' }, url);
}

/** A picture of the page; `phone` is taken once the page is in the list. */
async function shoot(page: Page, c: SiteCheck, o: SiteCheckOptions, as: 'shot' | 'phone' = 'shot'): Promise<Pick<SitePage, 'shot' | 'phone'>> {
  const name = as === 'shot' ? `page-${c.pages.length + 1}.jpg` : `page-${c.pages.length}-phone.jpg`;
  mkdirSync(path.join(o.artifactsDir, c.id), { recursive: true });
  try { await page.screenshot({ path: path.join(o.artifactsDir, c.id, name), type: 'jpeg', quality: 60, timeout: 8000 }); return { [as]: `${c.id}/${name}` }; } catch { return {}; }
}

async function easyToUse(page: Page, url: string, add: Add) {
  try {
    await page.evaluate(`if (!window.axe) { ${axe()}\n }`);
    const res = await page.evaluate(async (rules) => {
      const w = window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }> } };
      const r = await w.axe.run(document, { runOnly: { type: 'rule', values: rules }, resultTypes: ['violations'], elementRef: false });
      return r.violations.map((v) => ({ id: v.id, nodes: v.nodes.slice(0, 30).map((n) => n.html.slice(0, 160)) }));
    }, Object.keys(A11Y));
    for (const v of res) {
      const words = A11Y[v.id];
      if (!words) continue;
      const wholePage = v.id === 'html-has-lang' || v.id === 'document-title';
      for (const n of v.nodes) add({ kind: v.id, ...words }, url, wholePage ? undefined : n);
    }
  } catch { /* a page that blocks scripts is not a problem for its visitors */ }
}

/** Leftovers from templates and programming slips, with a little of the text around them. */
export function placeholderText(text: string): string[] {
  const out: string[] = [];
  for (const re of [/lorem ipsum/i, /\[object Object\]/, /\{\{\s*[\w.$]+\s*\}\}/, /\$\{[\w.]+\}/, /%%?[A-Z_]{4,}%%?/]) {
    const m = re.exec(text);
    if (m) out.push(text.slice(Math.max(0, m.index - 20), m.index + m[0].length + 30).replace(/\s+/g, ' ').trim());
  }
  return out;
}

/** The copyright year when it is behind; the first two months of a year are forgiven. */
export function oldYear(text: string, now: Date): number | undefined {
  const m = /(?:©|\(c\)|copyright)[^\d\n]{0,40}((?:19|20)\d\d)(?:\s*[-–—]\s*((?:19|20)\d\d|now|present|today))?/i.exec(text);
  if (!m || (m[2] && !/^\d/.test(m[2]))) return undefined;
  const y = Number(m[2] ?? m[1]);
  const ok = now.getMonth() < 2 ? now.getFullYear() - 1 : now.getFullYear();
  return y < ok ? y : undefined;
}
