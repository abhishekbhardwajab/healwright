/**
 * Screenshots of the Server logs feature for docs: a fake shop and a fake Loki,
 * a failing run with a server error next to its step, then the decision page.
 *   npx tsx scripts/logs-screenshots.ts [outDir]
 */
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { startServer } from '../src/server/index.js';

const out = path.resolve(process.argv[2] ?? 'docs/screenshots');
const lines: Array<{ ts: number; level: string; msg: string; svc: string }> = [];
const fake = createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  const json = (b: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  if (u.pathname === '/shop') { res.setHeader('content-type', 'text/html'); res.end(`<title>Shop</title><h1>Checkout</h1><button id="order" onclick="fetch('/shop/api/order',{method:'POST'}).then(r=>r.json()).then(j=>{document.getElementById('out').textContent=j.message})">Place order</button><p id="out"></p>`); return; }
  if (u.pathname === '/shop/api/order') {
    lines.push({ ts: Date.now(), level: 'error', msg: `java.lang.NullPointerException: Cannot invoke "Cart.total()" because "cart" is null at com.shop.OrderService.place(OrderService.java:88) order=${Math.floor(Math.random() * 1e6)}`, svc: 'checkout-api' });
    lines.push({ ts: Date.now(), level: 'warn', msg: 'Health check to inventory took 812 ms', svc: 'inventory' });
    lines.push({ ts: Date.now(), level: 'error', msg: 'Deprecated endpoint /v1/cart called by web-client', svc: 'gateway' });
    return json({ message: 'Something went wrong' });
  }
  if (u.pathname === '/loki/api/v1/query_range') {
    const from = Number(BigInt(u.searchParams.get('start')!) / 1000000n), to = Number(BigInt(u.searchParams.get('end')!) / 1000000n);
    const by = new Map<string, Array<[string, string]>>();
    for (const l of lines.filter((x) => x.ts >= from && x.ts <= to)) { const v = by.get(l.svc) ?? []; v.push([`${l.ts}000000`, JSON.stringify({ level: l.level, msg: l.msg, trace_id: Math.random().toString(16).slice(2, 18) })]); by.set(l.svc, v); }
    return json({ status: 'success', data: { resultType: 'streams', result: [...by].map(([svc, values]) => ({ stream: { service_name: svc, host: 'pod-7f9c' }, values })) } });
  }
  res.writeHead(404); res.end();
});

async function main() {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const fport = (fake.address() as { port: number }).port;
  const furl = (p: string) => `http://127.0.0.1:${fport}${p}`;
  const dataDir = path.resolve('.tmp/logs-shots');
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, logs: { allowedHosts: [`127.0.0.1:${fport}`], maxWaitMs: 200 } });
  const base = `http://localhost:${server.port}`;
  const call = async (method: string, url: string, body?: unknown) => (await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json() as Promise<any>;
  await call('POST', '/api/workspaces/default/log-sources', { kind: 'loki', name: 'Grafana Loki (staging)', config: { baseUrl: furl(''), via: 'loki' }, query: '{env="staging"}', minLevel: 'warn', padAfterSec: 0 });
  const nav = { id: 'n1', type: 'navigate', url: furl('/shop'), timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } };
  const click = { id: 'c1', type: 'click', name: 'Click "Place order"', target: { tagName: 'BUTTON', selectors: [{ strategy: 'css', value: '#order', score: 90 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } };
  const check = { id: 'a1', type: 'assert', name: 'Check "Order placed" is shown', target: { tagName: 'P', selectors: [{ strategy: 'css', value: '#out', score: 90 }] }, assertion: { kind: 'hasText', expected: 'Order placed' }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } };
  const t = await call('POST', '/api/tests', { name: 'Place an order', actions: [nav, click, check] });
  const runOnce = async () => {
    const { executionId } = await call('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1500, stepRetries: 0 } });
    for (let i = 0; i < 100; i++) { const e = await call('GET', `/api/executions/${executionId}`); if (e.status !== 'running' && e.status !== 'queued' && e.serverLogs) return e; await new Promise((r) => setTimeout(r, 200)); }
    throw new Error('run did not finish');
  };
  await runOnce();
  const errs = await call('GET', '/api/workspaces/default/log-errors?status=all');
  const dep = errs.items.find((k: any) => /Deprecated/.test(k.sample));
  await call('PUT', `/api/workspaces/default/log-errors/${dep.fingerprint}/decision`, { action: 'pass', note: 'Old mobile app still calls v1; harmless' });
  const npe = errs.items.find((k: any) => /NullPointer/.test(k.sample));
  await call('PUT', `/api/workspaces/default/log-errors/${npe.fingerprint}/decision`, { action: 'link', issueKey: 'SHOP-482', issueUrl: 'https://your-team.atlassian.net/browse/SHOP-482' });
  const health = errs.items.find((k: any) => /Health/.test(k.sample));
  await call('PUT', `/api/workspaces/default/log-errors/${health.fingerprint}/decision`, { action: 'ignore' });
  // Second run: the decisions apply on their own.
  await runOnce();

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 2 });
  await page.goto(`${base}/#/studio`);
  await page.getByTestId('test-select').selectOption({ label: 'Place an order' });
  await page.getByTestId('tab-results').click();
  await page.getByTestId('server-logs').waitFor({ timeout: 15000 });
  await page.getByTestId('server-logs').scrollIntoViewIfNeeded();
  await page.locator('section', { has: page.getByTestId('server-logs') }).last().screenshot({ path: path.join(out, 'server-logs-run.png') });
  await page.goto(`${base}/#/logs`);
  await page.getByTestId('logs-filter-all').click();
  await page.getByTestId('known-error').first().waitFor();
  await page.screenshot({ path: path.join(out, 'server-logs-known-errors.png') });
  await page.getByTestId('logs-tab-sources').click();
  await page.getByTestId('log-source-test').click();
  await page.getByTestId('log-source-tested').waitFor();
  await page.getByTestId('log-add-splunk').click();
  await page.screenshot({ path: path.join(out, 'server-logs-sources.png') });
  await browser.close();
  await server.close();
  fake.close();
  console.log(`Screenshots in ${out}`);
  process.exit(0);
}
void main().catch((e) => { console.error(e); process.exit(1); });
