import { expect, test, type Page } from '@playwright/test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import ts from 'typescript';
import { startServer } from '../src/server/index.js';
import { FEATURES } from '../src/features/catalog.js';
import { seedDemoHistory } from '../scripts/demo-dashboard.js';
import { FakeAi } from './fake-ai.js';

/** Every control says what it does when you point at it, and the label behaves. */
const DATA = '/tmp/healwright-hints-data';
const PAGES = ['studio', 'start', 'dashboard', 'tests', 'planner', 'flows', 'data', 'environments', 'network', 'runs', 'scripts', 'agents', 'monitors', 'grid', 'ci', 'bugs', 'logs',
  'readiness', 'exceptions', 'defects', 'ai', 'mcp', 'features', 'export', 'tour', 'simple', 'simple/new'];
let server: Awaited<ReturnType<typeof startServer>>;
let base: string;

test.beforeAll(async () => {
  rmSync(DATA, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir: DATA, ai: new FakeAi(), rateLimit: false, scripts: { executor: 'local', tickMs: 0 } });
  base = `http://localhost:${server.port}`;
  const send = async (method: string, path: string, body: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(r.ok, `${method} ${path}`).toBe(true);
  };
  await send('PUT', '/api/workspaces/default/features', { features: Object.fromEntries(FEATURES.filter((f) => !f.always && !f.server).map((f) => [f.id, true])) });
  const shop = JSON.parse(readFileSync('examples/healwright-tests/search-and-add-to-cart.json', 'utf8')) as { actions: unknown };
  await send('POST', '/api/tests', { name: 'Search', workspaceId: 'default', actions: shop.actions });
  await send('POST', '/api/workspaces/default/environments', { name: 'Staging', baseUrl: 'https://staging.example.com', variables: {} });
  seedDemoHistory(server.store, 'default');
});
test.afterAll(async () => { await server?.close(); });

const open = async (page: Page, hash: string) => {
  await page.evaluate((h) => { location.hash = `/${h}`; }, hash);
  await page.waitForTimeout(250); // the page starts asking for its data
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.querySelectorAll('details').forEach((d) => { d.open = true; }));
};

/** Controls without a word of explanation. One that already explains itself in a sentence is fine. */
const unexplained = (page: Page) => page.evaluate(() => [...new Set(
  [...document.querySelectorAll<HTMLElement>('button,a[href],select,input,textarea,summary')]
    .filter((e) => !e.closest('.monaco-editor') && e.checkVisibility() && e.getClientRects().length > 0)
    .filter((e) => !e.closest('[title]:not([title=""])') && (e.closest('label')?.textContent ?? '').length < 60)
    .map((e) => `${e.tagName.toLowerCase()} ${e.dataset.testid ?? ''} "${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 50)}"`),
)]);

/** Reads the screens' source, so it also covers dialogs and forms that the page test below does not open. */
test('every control in the source has a title', () => {
  const CONTROL = /^(button|a|select|input|textarea|summary|Btn|MenuButton)$/;
  // These say all there is to say, and a long text beside the control is an explanation already.
  const PLAIN = /^(Cancel|Close|Keep|Keep it|Not now|Done)$/;
  const missing: string[] = [];
  for (const file of readdirSync('web/src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'))) {
    const src = ts.createSourceFile(file, readFileSync(`web/src/${file}`, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const text = (n: ts.Node): string => {
      let all = '';
      const walk = (x: ts.Node) => { if (ts.isJsxText(x)) all += x.text; if (!ts.isJsxAttributes(x)) ts.forEachChild(x, walk); };
      walk(n);
      return all.replace(/\s+/g, ' ').trim();
    };
    const visit = (n: ts.Node, explained: boolean) => {
      const tag = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : undefined;
      if (tag) {
        const name = tag.tagName.getText();
        const attr = (a: string) => tag.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText() === a);
        const passesOn = tag.attributes.properties.some(ts.isJsxSpreadAttribute); // Btn itself
        const own = attr('title') || (name === 'MenuButton' && attr('icon')) || /role="(menuitem|option)/.test(tag.attributes.getText()) || passesOn;
        const said = text(n);
        if (!explained && !own && CONTROL.test(name) && !PLAIN.test(said) && said.length < 60) missing.push(`${file}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1} <${name}> ${said.slice(0, 40)}`);
        // The title of a dialog is its heading, not an explanation.
        if (name !== 'Modal') explained ||= own;
      }
      ts.forEachChild(n, (c) => visit(c, explained));
    };
    visit(src, false);
  }
  expect(missing, 'give these a title="…": one short sentence on what the control does').toEqual([]);
});

test('every control on every page says what it does', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(base);
  await page.getByTestId('test-select').selectOption({ index: 1 });
  await expect(page.getByTestId('step').first()).toBeVisible();
  for (const p of PAGES) {
    await open(page, p);
    expect.soft(await unexplained(page), `${p}: give these a title="…" that says what they do`).toEqual([]);
  }
});

test('pointing at a control shows one label, inside the window, and leaves the control as it was', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto(base);
  const tip = page.getByRole('tooltip');
  const record = page.getByTestId('record');
  await record.hover();
  await expect(tip).toHaveText('Open the page and turn what you do into steps');
  await expect(record).toHaveAttribute('title', ''); // the browser's own label would come on top
  await page.mouse.move(2, 690);
  await expect(tip).toBeHidden();
  await expect(record).toHaveAttribute('title', 'Open the page and turn what you do into steps');

  // Every control of the top bar and the menu, also at the edges and also when switched off.
  const wrong: string[] = [];
  for (const el of await page.locator('header button, header select, nav button, nav a').all()) {
    if (!(await el.isVisible())) continue;
    await page.mouse.move(550, 400);
    await el.hover({ force: true });
    await expect(tip, (await el.evaluate((e) => e.outerHTML)).slice(0, 200)).toHaveCSS('visibility', 'visible');
    const b = (await tip.boundingBox())!, c = (await el.boundingBox())!;
    if (b.x < 0 || b.y < 0 || b.x + b.width > 1100 || b.y + b.height > 700) wrong.push(`outside the window: ${await tip.textContent()}`);
    if (c.height <= 72 && c.width <= 420 && b.y < c.y + c.height && b.y + b.height > c.y && b.x < c.x + c.width && b.x + b.width > c.x) wrong.push(`covers its control: ${await tip.textContent()}`);
  }
  expect(wrong).toEqual([]);
});

test('a button with only an icon keeps its name while its label shows', async ({ page }) => {
  await page.goto(base);
  await page.evaluate(() => {
    const b = document.createElement('button');
    b.id = 'icon-only'; b.title = 'Do the thing'; b.innerHTML = '<svg width="16" height="16"></svg>';
    b.style.cssText = 'position:fixed;left:400px;top:400px;z-index:99';
    document.body.append(b);
  });
  await page.locator('#icon-only').hover();
  await expect(page.getByRole('tooltip')).toHaveText('Do the thing');
  await expect(page.getByRole('button', { name: 'Do the thing' })).toBeVisible();
  await page.mouse.move(700, 600);
  await expect(page.locator('#icon-only')).not.toHaveAttribute('aria-label', /./);
  await expect(page.locator('#icon-only')).toHaveAttribute('title', 'Do the thing');
});

test('the keyboard shows labels too; a click, a key or a tap does not', async ({ page, browser }) => {
  await page.goto(base);
  const tip = page.getByRole('tooltip');
  await page.getByTestId('test-select').focus();
  await page.waitForTimeout(600);
  await expect(tip).toHaveCount(0); // put there by the screen, not by the person
  await page.keyboard.press('Tab');
  await expect(tip).toBeVisible();
  const focused = await page.evaluate(() => document.activeElement?.closest('[title]')?.getAttribute('title'));
  await expect(tip).toHaveText(focused!);
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);

  await page.getByTestId('record').hover();
  await expect(tip).toBeVisible();
  await page.mouse.down();
  await expect(tip).toHaveCount(0);
  await page.mouse.move(600, 500);
  await page.mouse.up();

  const phone = await browser.newContext({ hasTouch: true, viewport: { width: 800, height: 900 } });
  const p = await phone.newPage();
  await p.goto(base);
  await p.getByTestId('add-step').tap();
  await p.waitForTimeout(600);
  await expect(p.getByRole('tooltip')).toHaveCount(0);
  await phone.close();
});
