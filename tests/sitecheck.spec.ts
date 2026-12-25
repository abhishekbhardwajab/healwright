/**
 * Website check-up: an address in, a plain list of problems out, without a
 * recording. A small site with known faults is served here, so each finding
 * has a cause, and a clean site has none.
 */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { startServer } from '../src/server/index.js';
import { mayFollow, oldYear, placeholderText, siteAddress } from '../src/sitecheck/run.js';
import { siteChanges, siteMessage, siteVerdict, type SiteCheck } from '../src/sitecheck/types.js';
import { TMP, type Server } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title></head><body>${body}</body></html>`;

/** Requests per path, to prove what the check-up did not touch. */
const hits: Record<string, string[]> = {};
/** What the weekly website looks like now, and the messages sent about it. */
let weekly: 'same' | 'worse' | 'down' = 'same';
const told: Array<{ kind: string; title: string; site: { lines: string[] }; links: { report?: string } }> = [];
let clock = 0;
let sites: http.Server;
let site: string;
let server: Server;
let base: string;
const year = new Date().getFullYear();

test.beforeAll(async () => {
  sites = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    (hits[u.pathname] ??= []).push(req.method!);
    const html = (s: string, code = 200) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(s); };
    if (u.pathname === '/bad/') return html(page('Shop', `<h1>Shop</h1><img src="/logo.png" alt="Logo" width="40" height="40"><img src="/bad/gone.png" alt="Team" width="100" height="100">
      <a href="/bad/about">About us</a> <a href="/bad/missing">Old offer</a> <a href="/logout">Log out</a> <a href="/bad/item?action=delete">x</a> <a href="/bad/remove-me">Remove account</a>
      <input type="text"><p>Hello {{ customer.name }}</p><div style="width:900px;height:10px;background:#eee"></div><p>© 2019 Shop</p><script>undefinedFunction()</script>`));
    if (u.pathname === '/bad/about') return html(page('About', `<h1>About</h1><img src="/bad/gone.png" alt="Team" width="100" height="100"><p>Lorem ipsum dolor sit amet</p>`));
    if (u.pathname === '/good/') return html(page('Bakery', `<h1>Bakery</h1><img src="/logo.png" alt="Logo" width="40" height="40"><a href="/good/hours">Opening hours</a><p>© 2010–${year} Bakery</p>`));
    if (u.pathname === '/good/hours') return html(page('Hours', '<h1>Hours</h1><p>Every day</p><a href="/good/">Home</a>'));
    if (u.pathname === '/many/') return html(page('Many', `<h1>Many</h1>${Array.from({ length: 15 }, (_, i) => `<a href="/many/${i}">Page ${i}</a> `).join('')}`));
    if (/^\/many\/\d+$/.test(u.pathname)) return u.pathname === '/many/14' ? html('gone', 410) : html(page(`Page ${u.pathname}`, '<h1>Page</h1>'));
    if (u.pathname === '/weekly/') {
      if (weekly === 'down') return html(page('Error', '<h1>Oops</h1>'), 500);
      return html(page('Weekly', `<h1>Weekly</h1><img src="/weekly/old.png?v=${Math.random()}" alt="Old" width="40" height="40">${weekly === 'worse' ? '<a href="/weekly/gone">New offer</a>' : ''}`));
    }
    if (u.pathname === '/hook') { let b = ''; req.on('data', (x) => (b += x)); req.on('end', () => { told.push(JSON.parse(b)); html('ok'); }); return; }
    if (u.pathname === '/wall/') return html(page('Just a moment...', '<h1>Checking your browser</h1>'), 403);
    if (u.pathname === '/broken/') return html(page('Error', '<h1>Oops</h1>'), 500);
    if (u.pathname === '/logo.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG); }
    if (u.pathname === '/hang/') { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<!doctype html><h1>Hi</h1>'); return; }
    return html('not found', 404);
  });
  await new Promise<void>((r) => sites.listen(0, '127.0.0.1', r));
  site = `http://127.0.0.1:${(sites.address() as AddressInfo).port}`;
  const dataDir = path.join(TMP, 'data-sitecheck');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, siteChecks: { tickMs: 0, now: () => Date.now() + clock },
    integrations: { allowedHosts: [new URL(site).host], retryDelaysMs: [10], publicUrl: 'https://studio.example.com/' } });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await server?.close(); sites?.closeAllConnections(); sites?.close(); });

const call = async (method: string, url: string, body?: unknown) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() as any }; };
const PATH = '/api/workspaces/default/site-checks';
async function checkUp(url: string): Promise<SiteCheck> {
  const s = await call('POST', PATH, { url });
  expect(s.status, JSON.stringify(s.json)).toBe(200);
  let c: SiteCheck = s.json;
  await expect.poll(async () => (c = (await call('GET', `${PATH}/${s.json.id}`)).json).status, { timeout: 50_000 }).not.toBe('running');
  return c;
}

test('finds what is wrong with a site, and leaves risky links alone', async () => {
  const c = await checkUp(`${site}/bad/`);
  expect(c.status, c.error).toBe('done');
  const kinds = Object.fromEntries(c.findings.map((f) => [f.kind, f]));
  expect(kinds['broken-picture']).toMatchObject({ level: 'broken', count: 1 }); // the same picture on two pages is one problem
  expect(kinds['broken-link'].places).toEqual([{ page: `${site}/bad/`, what: `“Old offer” → ${site}/bad/missing` }]);
  expect(kinds['script-error'].places[0].what).toContain('undefinedFunction');
  expect(kinds['unfinished-text'].places.map((p) => p.what).join('|')).toMatch(/customer\.name[^|]*\|.*Lorem ipsum/);
  expect(kinds['old-year'].next).toBe(`Change 2019 to ${year}.`);
  expect(kinds['phone-width'].places).toEqual([{ page: `${site}/bad/` }]);
  expect(kinds.label.level).toBe('fix');
  expect(kinds['no-https']).toBeUndefined(); // a local address
  expect(c.findings[0].level).toBe('broken');
  expect(siteVerdict(c)).toEqual({ tone: 'bad', text: '2 things are broken for visitors' });
  expect(siteMessage(c)).toContain('Pictures that do not show');
  expect(hits['/logout'] ?? hits['/bad/item'] ?? hits['/bad/remove-me']).toBeUndefined();
  expect(new Set(Object.values(hits).flat())).toEqual(new Set(['GET']));
  for (const file of [c.pages[0].shot, c.pages[0].phone]) expect((await fetch(`${base}/artifacts/${file}`)).status, file).toBe(200);
  const shot = await fetch(`${base}/artifacts/${c.pages[0].shot}`);
  expect(shot.headers.get('content-type')).toContain('image/jpeg');
});

test('a healthy site has no findings', async () => {
  const c = await checkUp(`${site}/good/`);
  expect(c.findings).toEqual([]);
  expect(c.pages.map((p) => p.title)).toEqual(['Bakery', 'Hours']);
  expect(siteVerdict(c).tone).toBe('good');
});

test('opens eight pages and only asks about the other links', async () => {
  const c = await checkUp(`${site}/many/`);
  expect(c.pages).toHaveLength(8);
  expect(c.linksChecked).toBe(8);
  expect(c.findings.map((f) => [f.kind, f.places[0].what])).toEqual([['broken-link', `“Page 14” → ${site}/many/14`]]);
});

test('a site that turns robots away is not called broken; an error page and a dead address are', async () => {
  const wall = await checkUp(`${site}/wall/`);
  expect(wall).toMatchObject({ blocked: true, findings: [] });
  expect(siteVerdict(wall).tone).toBe('unknown');
  expect((await checkUp(`${site}/broken/`)).findings[0]).toMatchObject({ kind: 'site-error', level: 'broken' });
  const dead = await checkUp('http://127.0.0.1:9/').catch((e) => e);
  expect(dead.findings?.[0]?.kind ?? String(dead)).toMatch(/site-down|cannot be checked|not allowed/);
});

test('one at a time per workspace; stopping, deleting and wrong input', async () => {
  const a = await call('POST', PATH, { url: `${site}/hang/` });
  expect((await call('POST', PATH, { url: `${site}/good/` })).status).toBe(429);
  expect((await call('POST', `${PATH}/${a.json.id}/stop`)).json.status).toBe('stopped');
  expect((await call('DELETE', `${PATH}/${a.json.id}`)).json.deleted).toBe(true);
  expect((await call('GET', `${PATH}/${a.json.id}`)).status).toBe(404);
  const done = await checkUp(`${site}/good/`);
  const dir = path.join(TMP, 'data-sitecheck/artifacts', done.id);
  expect(existsSync(dir)).toBe(true);
  await call('DELETE', `${PATH}/${done.id}`);
  await expect.poll(() => existsSync(dir)).toBe(false);
  for (const url of ['', 'shop', 'file:///etc/passwd', 'javascript:alert(1)', 'http://user:pw@example.com', 'two words.com', 42, 'http://169.254.169.254/latest/meta-data']) {
    expect((await call('POST', PATH, { url })).status, String(url)).toBe(400);
  }
  expect((await call('POST', '/api/workspaces/nope/site-checks', { url: site })).status).toBeGreaterThanOrEqual(403);
  await call('PUT', '/api/workspaces/default/features', { features: { sitecheck: false } });
  expect((await call('GET', PATH)).status).toBe(403);
  await call('PUT', '/api/workspaces/default/features', { features: { sitecheck: true } });
});

test('says what is new and what is gone since last time', () => {
  const f = (kind: string, ...places: Array<{ page: string; what?: string }>) => ({ kind, level: 'fix' as const, title: kind, why: '', next: '', places, count: places.length });
  const check = (pages: string[], findings: SiteCheck['findings'], more: Partial<SiteCheck> = {}): SiteCheck => ({ id: 'x', workspaceId: 'w', url: 'https://a.b/', status: 'done', startedAt: 0, by: 'me', linksChecked: 0, pages: pages.map((url) => ({ url, title: '', loadMs: 1 })), findings, ...more });
  const [home, shop] = ['https://a.b/', 'https://a.b/shop'];
  const before = check([home, shop], [f('broken-link', { page: home, what: 'old' }, { page: home, what: 'stays' }), f('phone-width', { page: shop }), f('slow', { page: home, what: '5 seconds' })]);
  const now = check([home], [f('broken-link', { page: home, what: 'stays' }, { page: home, what: 'new' }), f('slow', { page: home, what: '6 seconds' })]);
  // The shop was not opened this time, so its problem is not called gone.
  expect(siteChanges(before, now)).toEqual({ fresh: [{ title: 'broken-link', place: { page: home, what: 'new' } }], gone: [{ title: 'broken-link', place: { page: home, what: 'old' } }] });
  expect(siteChanges(before, { ...now, blocked: true })).toBeUndefined();
  const many = check([home], [{ ...f('broken-link', { page: home, what: 'other' }), count: 30 }]);
  expect(siteChanges(before, many)!.gone.map((g) => g.title)).toEqual(['slow']);
});

const WATCHES = '/api/workspaces/default/site-watches';
test('every week: silent while nothing is new, one message for something new, a second look before "down"', async () => {
  test.setTimeout(120_000);
  const DAY = 86_400_000;
  const url = `${site}/weekly/`;
  const hook = (await call('POST', '/api/workspaces/default/integrations', { kind: 'webhook', name: 'Owner', events: ['test.failed'], secrets: { url: `${site}/hook` } })).json;
  const first = await checkUp(url);
  const w = (await call('POST', WATCHES, { url, notify: [hook.id] })).json;
  const get = () => server.store.getSiteWatch(w.id)!;
  /** Lets the time come, and waits for the check-up that starts by itself. */
  const pass = async (ms: number) => {
    clock += ms;
    const before = get().lastCheckId;
    server.siteChecks.tick();
    expect(get().lastCheckId).not.toBe(before);
    const id = get().lastCheckId!;
    await expect.poll(() => server.store.getSiteCheck(id)!.status, { timeout: 40_000 }).toBe('done');
    await server.alerts!.idle();
    return server.store.getSiteCheck(id)!;
  };

  server.siteChecks.tick();
  expect(get().lastCheckId).toBeUndefined(); // not due yet
  const planned = get().nextAt;
  // The known broken picture (with an address that differs every time) is no news. Two weeks late runs once.
  const second = await pass(15 * DAY);
  expect(second).toMatchObject({ watchId: w.id, by: first.by });
  expect(second.findings.map((f) => f.kind)).toContain('broken-picture');
  expect(get().nextAt).toBe(planned + 14 * DAY);
  expect(told).toEqual([]);

  weekly = 'worse';
  const third = await pass(7 * DAY);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({ kind: 'site.check', title: expect.stringMatching(/^1 new problem on 127/), links: { report: `https://studio.example.com/?workspace=default#/simple/site/${third.id}` } });
  expect(told[0].site.lines).toEqual([expect.stringContaining('“New offer”')]);
  await pass(7 * DAY);
  expect(told).toHaveLength(1); // said once

  weekly = 'down';
  await pass(7 * DAY);
  expect(told).toHaveLength(1);
  expect(get().recheckAt).toBeTruthy();
  await pass(11 * 60_000);
  expect(told.at(-1)!.title).toMatch(/does not work for visitors$/);
  expect(get()).toMatchObject({ down: true });
  weekly = 'worse';
  await pass(7 * DAY);
  expect(told).toHaveLength(3);
  expect(told.at(-1)).toMatchObject({ title: expect.stringMatching(/works again$/), site: { lines: ['Visitors can open it again.'] } });

  // The last good one stays, however many others are made; switched off means paused.
  const last = get().lastCheckId!;
  for (let i = 0; i < 25; i++) server.store.saveSiteCheck({ ...first, id: `other-${i}`, url: 'https://other.example/', startedAt: Date.now() + clock + 1 + i });
  expect(server.store.getSiteCheck(last)).toBeTruthy();
  expect(server.store.listSiteChecks('default').length).toBeLessThanOrEqual(22);
  await call('PUT', '/api/workspaces/default/features', { features: { sitecheck: false } });
  clock += 7 * DAY;
  server.siteChecks.tick();
  expect(get().lastCheckId).toBe(last);
  expect((await call('GET', WATCHES)).status).toBe(403);
  await call('PUT', '/api/workspaces/default/features', { features: { sitecheck: true } });

  expect((await call('POST', WATCHES, { url, notify: [] })).json).toMatchObject({ id: w.id, notify: [] }); // same address: changed, not doubled
  for (const body of [{ url: 'shop' }, { url, notify: ['nope'] }, { url, notify: 'x' }]) expect((await call('POST', WATCHES, body)).status).toBe(400);
  for (let i = 1; i < 5; i++) expect((await call('POST', WATCHES, { url: `${site}/w${i}` })).status).toBe(200);
  expect((await call('POST', WATCHES, { url: `${site}/w5` })).status).toBe(400);
  for (const x of (await call('GET', PATH)).json.watches) expect((await call('DELETE', `${WATCHES}/${x.id}`)).status).toBe(200);
  expect(server.store.listSiteWatches()).toEqual([]);
});

test('small rules', () => {
  const net = { mode: 'default' as const };
  expect(siteAddress(' example.com/x ', net)).toEqual({ url: 'https://example.com/x', guessedHttps: true });
  expect(siteAddress('localhost:3000', net).url).toBe('http://localhost:3000/');
  expect(siteAddress('http://example.com', net).guessedHttps).toBe(false);
  expect(() => siteAddress('http://10.0.0.1/', { mode: 'public' })).toThrow();
  const link = (href: string, text = '') => mayFollow({ href, text, nofollow: false, download: false });
  for (const u of ['https://a.b/sign-out', 'https://a.b/logoff', 'https://a.b/?add-to-cart=3', 'https://a.b/cart/add/1', 'https://a.b/unsubscribe/x', 'https://a.b/p?do=1', 'mailto:x@a.b']) expect(link(u), u).toBe(false);
  expect(link('https://a.b/x', 'Sign out')).toBe(false);
  for (const u of ['https://a.b/blog', 'https://a.b/login', 'https://a.b/products/cartoon']) expect(link(u), u).toBe(true);
  expect(oldYear('© 2015 - 2023 X', new Date('2025-06-01'))).toBe(2023);
  expect(oldYear('Copyright 2024', new Date('2025-01-15'))).toBeUndefined();
  expect(oldYear('© 2015 - present', new Date('2025-06-01'))).toBeUndefined();
  expect(oldYear('founded 1999', new Date('2025-06-01'))).toBeUndefined();
  expect(placeholderText('Dear ${name}, total [object Object]')).toHaveLength(2);
  expect(placeholderText('All good here, 100%')).toEqual([]);
});
