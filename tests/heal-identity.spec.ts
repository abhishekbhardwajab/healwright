import { test, expect } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { bootServer, pickAssert, record, replay, settle, toTest } from './helpers.js';
import { FakeAi } from './fake-ai.js';
import { CHECK_STEP_FLAG, checkIdentity, identifiesElement } from '../src/replay/identity.js';
import type { Action, ElementTarget, Execution, SelectorCandidate, TestCase } from '../src/model/actions.js';

/**
 * A recorded fallback locator must never stand in for a removed element. The
 * structural locator ("first button in this box") still matches exactly one
 * element after a button is removed: its neighbour.
 */

const css = (value: string, extra: Partial<SelectorCandidate> = {}): SelectorCandidate => ({ strategy: 'css', value, score: 30, ...extra });
const role = (value: string, name?: string, extra: Partial<SelectorCandidate> = {}): SelectorCandidate => ({ strategy: 'role', value, score: 90, ...(name ? { options: { name } } : {}), ...extra });

test.describe('which locators say what element they want', () => {
  test('names, ids and unique attributes do; positions, styles and kinds do not', () => {
    const yes: SelectorCandidate[] = [
      role('button', 'Pay'), css('#pay'), css('input[name="email"]'), css('[data-qa="pay"]'), css('a[href="/cart"]'), css('ul > li:nth-of-type(2) > #pay'),
      css('button:has-text("Pay")'), css('#a\\:b'), css('tr', { options: { hasText: 'Alice' } }),
      { strategy: 'testid', value: 'pay', score: 100 }, { strategy: 'xpath', value: '//input[@name="q"]', score: 60 }, { strategy: 'xpath', value: "//*[@text='Add']", score: 75 },
      { strategy: 'accessibilityId', value: 'pay', score: 95 },
    ];
    const no: SelectorCandidate[] = [
      role('button'), css('#r > button:nth-of-type(1)'), css('#r > p'), css('button.btn.primary'), css('button[type="submit"]'), css('a[href="#"]'), css('.x:nth-child(2) [data-x="y"]'),
      css('#ember123', { notes: ['id looks generated'] }), role('button', 'Delete', { options: { name: 'Delete', nth: 1 } }), css('#row', { matchCount: 3 }),
      { ...role('button', 'Delete'), parent: css('li:nth-of-type(2)') },
      { strategy: 'xpath', value: '/html/body/div[2]/button', score: 10 }, { strategy: 'xpath', value: '//button', score: 10 }, { strategy: 'className', value: 'Button', score: 15 },
    ];
    expect(yes.filter((s) => !identifiesElement(s))).toEqual([]);
    expect(no.filter(identifiesElement)).toEqual([]);
  });

  test('a position counts only when the recorded name is still there and was not shared', () => {
    const pos = css('#r > button:nth-of-type(1)');
    const t: ElementTarget = { tagName: 'BUTTON', role: 'button', accessibleName: 'Place order', attributes: {}, selectors: [role('button', 'Place order'), pos] };
    expect(checkIdentity(t, pos, { tag: 'button', names: ['Save for later'] })).toMatchObject({ ok: false, reason: expect.stringContaining('"Save for later" instead of "Place order"') });
    expect(checkIdentity(t, pos, { tag: 'button', names: [] }).ok).toBe(false);
    expect(checkIdentity(t, pos, { tag: 'button', names: ['PLACE  order'] })).toMatchObject({ ok: true, flag: expect.stringContaining('position') });
    // "Delete" in every row: the next row's button has the right name too.
    const row: ElementTarget = { ...t, accessibleName: 'Delete', selectors: [role('button', 'Delete', { parent: css('tr', { options: { hasText: 'Alice' } }) }), pos] };
    expect(checkIdentity(row, pos, { tag: 'button', names: ['Delete'] })).toMatchObject({ ok: false, reason: expect.stringContaining('several elements') });
    // Recorded without a name: a named neighbour is a different element; a nameless one is used, for review.
    const icon: ElementTarget = { tagName: 'BUTTON', role: 'button', attributes: {}, selectors: [css('#x'), pos] };
    expect(checkIdentity(icon, pos, { tag: 'button', names: ['Help'] }).ok).toBe(false);
    expect(checkIdentity(icon, pos, { tag: 'button', names: [] })).toMatchObject({ ok: true, flag: expect.any(String) });
    // An id is proof enough, but a button that became a text field is flagged.
    expect(checkIdentity(t, css('#place'), { tag: 'button', names: ['Buy'] })).toEqual({ ok: true, flag: undefined });
    expect(checkIdentity(t, css('#place'), { tag: 'input', type: 'text', names: [] }).flag).toContain('kind changed');
  });
});

/** A cart whose button can be renamed, restyled, moved or removed through the address. */
const CART = `<!doctype html><title>Cart</title><h1>Cart</h1><div id="r"></div><p id="status">Draft</p><script>
const q = new URLSearchParams(location.search), f = (k) => q.get(k) || '0';
const place = { t: f('label') === '1' ? 'Complete purchase' : 'Place order', id: f('id') === '1' ? 'btn-x9' : 'place-order', c: f('style') === '1' ? 'cta-new' : 'btn primary', o: 'Confirmed' };
const rest = [{ t: 'Save for later', id: 'save', c: 'btn', o: 'Saved' }, { t: 'Back to cart', id: 'back', c: 'btn', o: 'Back' }, { t: 'Apply coupon', id: 'coupon', c: 'btn', o: 'Coupon' }];
let b = [place, ...rest]; if (f('order') === '1') b = [...rest, place]; if (f('order') === '2') b = [rest[0], place, rest[1], rest[2]];
if (f('gone') === '1') b = b.filter((x) => x !== place);
for (const x of b) { const e = document.createElement('button'); e.textContent = x.t; e.id = x.id; e.className = x.c; e.onclick = () => { document.getElementById('status').textContent = x.o; }; document.getElementById('r').append(e); }
</script>`;
const ROWS = `<!doctype html><title>Users</title><table><tbody></tbody></table><p id="status">None</p><script>
const gone = new URLSearchParams(location.search).get('gone');
for (const n of ['Alice', 'Bob', 'Cara']) { if (n === gone) continue; const r = document.querySelector('tbody').insertRow(); r.insertCell().textContent = n; const e = document.createElement('button'); e.textContent = 'Delete'; e.onclick = () => { document.getElementById('status').textContent = 'Deleted ' + n; }; r.insertCell().append(e); }
</script>`;

test.describe('replay on a changed page', () => {
  let ctx: Awaited<ReturnType<typeof bootServer>>;
  let site: http.Server;
  let base: string;
  let cart: Action[];
  let rows: Action[];
  const fake = new FakeAi();

  test.beforeAll(async () => {
    site = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(q.url!.startsWith('/rows') ? ROWS : CART); }).listen(0, '127.0.0.1');
    await new Promise((r) => site.once('listening', r));
    base = `http://localhost:${(site.address() as AddressInfo).port}`;
    ctx = await bootServer('heal-identity', fake);
    cart = (await record(ctx.dataDir, async (page, s) => {
      await s.navigate(`${base}/cart`);
      await page.getByRole('button', { name: 'Place order' }).click(); await settle(s);
      await pickAssert(s, page.locator('#status'), { kind: 'hasText', expected: 'Confirmed' });
    })).actions;
    rows = (await record(ctx.dataDir, async (page, s) => {
      await s.navigate(`${base}/rows`);
      await page.getByRole('row', { name: 'Alice' }).getByRole('button').click(); await settle(s);
    })).actions;
  });
  test.afterAll(async () => { site?.close(); await ctx?.server.close(); });

  const at = (actions: Action[], url: string, name = 'changed'): TestCase => {
    const t = toTest(name, structuredClone(actions));
    (t.actions[0] as Extract<Action, { type: 'navigate' }>).url = base + url;
    return t;
  };
  const run = (t: TestCase, aiHealing: 'off' | 'suggest' | 'auto' = 'off') => replay(ctx.dataDir, t, undefined, { stepTimeoutMs: 800, aiHealing }, fake);

  /** right: the recorded button was clicked. wrong: another one was. stopped: the step failed instead. */
  async function tally(queries: string[]) {
    const out: Record<'right' | 'wrong' | 'stopped', string[]> = { right: [], wrong: [], stopped: [] };
    const queue = [...queries];
    await Promise.all(Array.from({ length: 3 }, async () => {
      for (let q = queue.shift(); q; q = queue.shift()) {
        const ex = await run(at(cart, `/cart?${q}`));
        out[ex.steps[1].status !== 'passed' ? 'stopped' : ex.steps[2]?.status === 'passed' ? 'right' : 'wrong'].push(q);
      }
    }));
    return out;
  }

  test('24 ordinary changes: never the wrong button; it stops only when both its name and id changed', async () => {
    const queries = [0, 1].flatMap((id) => [0, 1].flatMap((label) => [0, 1].flatMap((style) => [0, 1, 2].map((order) => `id=${id}&label=${label}&style=${style}&order=${order}`))));
    const r = await tally(queries);
    expect(r.wrong).toEqual([]);
    expect(r.stopped.filter((q) => !q.startsWith('id=1&label=1'))).toEqual([]);
    expect(r.right.length + r.stopped.length).toBe(24);
    console.log(`changes: ${r.right.length} right, ${r.stopped.length} stopped, ${r.wrong.length} wrong`);
  });

  test('8 removals: the step fails and says what is there instead', async () => {
    const r = await tally([0, 1].flatMap((id) => [0, 1].flatMap((style) => [0, 1].map((order) => `gone=1&id=${id}&style=${style}&order=${order}`))));
    expect(r).toMatchObject({ right: [], wrong: [] });
    expect(r.stopped).toHaveLength(8);
    const ex = await run(at(cart, '/cart?gone=1'));
    expect(ex.status).toBe('failed');
    expect(ex.steps[1].error).toContain('Element not found: button "Place order"');
    expect(ex.steps[1].error).toContain('"Save for later" instead of "Place order"');
    expect(ex.healProposals ?? []).toEqual([]);
  });

  test("a removed table row does not send its Delete click to the next row", async () => {
    const ok = await run(at(rows, '/rows'));
    expect(ok.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
    const ex = await run(at(rows, '/rows?gone=Alice'));
    expect(ex.steps[1].status).toBe('failed');
  });

  test('the AI is asked about a removed button, and its "not there" answer fails the step', async () => {
    fake.healRequests = [];
    fake.onHeal = () => ({ elementIndex: -1, confidence: 0.9, reasoning: 'The order button is gone.' });
    const ex = await run(at(cart, '/cart?gone=1'), 'suggest');
    expect(fake.healRequests).toHaveLength(1);
    expect(ex.steps[1].status).toBe('failed');
  });

  test('auto mode: no fix saved for a removed button; position-only fixes and fixes on checks wait for review', async ({ request }) => {
    const api = `http://localhost:${ctx.server.port}/api`;
    const auto = async (t: TestCase) => {
      const saved: TestCase = await (await request.post(`${api}/tests`, { data: t })).json();
      const { executionId } = await (await request.post(`${api}/tests/${saved.id}/run`, { data: { options: { stepTimeoutMs: 800, aiHealing: 'auto' } } })).json();
      const get = async (): Promise<Execution> => (await request.get(`${api}/executions/${executionId}`)).json();
      await expect.poll(async () => (await get()).status, { timeout: 30_000 }).toMatch(/passed|failed/);
      return { ex: await get(), before: saved, after: await (await request.get(`${api}/tests/${saved.id}`)).json() as TestCase };
    };
    const primary = (t: TestCase, i: number) => t.actions[i].target!.selectors[0];

    // Removed, and no later check to catch it: this used to pass and save the neighbour's locator.
    fake.onHeal = () => ({ elementIndex: -1, confidence: 0.9, reasoning: 'Gone.' });
    const gone = await auto(at(cart.slice(0, 2), '/cart?gone=1', 'gone'));
    expect(gone.ex.status).toBe('failed');
    expect(primary(gone.after, 1)).toEqual(primary(gone.before, 1));

    // Same button and place, but only the position still matches.
    const t = at(cart.slice(0, 2), '/cart', 'position');
    t.actions[1].target!.selectors = [css('#old-id', { score: 68 }), css('#r > button:nth-of-type(1)')];
    const pos = await auto(t);
    expect(pos.ex.status).toBe('passed');
    expect(pos.ex.healProposals![0]).toMatchObject({ source: 'fallback', status: 'pending', heldForReview: 'flagged for review', riskFlags: [expect.stringContaining('position')] });
    expect(primary(pos.after, 1)).toEqual(primary(pos.before, 1));

    // A check re-pointed by a confident AI.
    const c = at(cart, '/cart', 'check');
    c.actions[2].target!.selectors = [css('#old-status', { score: 68 })];
    fake.onHeal = (req) => ({ elementIndex: req.elements.find((e) => e.attributes.id === 'status')!.index, confidence: 0.99, reasoning: 'Same status line.' });
    const check = await auto(c);
    expect(check.ex.status).toBe('passed');
    expect(check.ex.healProposals![0]).toMatchObject({ source: 'ai', status: 'pending', heldForReview: 'flagged for review', riskFlags: [CHECK_STEP_FLAG] });
    expect(primary(check.after, 2)).toEqual(primary(check.before, 2));

    // A fallback that names the element is still saved without asking.
    const named = at(cart.slice(0, 2), '/cart', 'named');
    named.actions[1].target!.selectors.unshift({ strategy: 'testid', value: 'gone', score: 100 });
    const fine = await auto(named);
    expect(fine.ex.healProposals![0]).toMatchObject({ source: 'fallback', status: 'accepted' });
    expect(primary(fine.after, 1)).toEqual(cart[1].target!.selectors[0]);
  });
});
