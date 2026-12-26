/**
 * Tests exported as complete code projects (docs/CODE_PROJECTS.md).
 *
 * Here: what is written, by the API, the command line and the studio page.
 * `npm run export-matrix` (its own CI job) also runs the projects with Maven,
 * npm and behave, against a working and a broken app.
 */
import { test, expect } from '@playwright/test';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { chromium } from 'playwright';
import ts from 'typescript';
import { main } from '../src/cli/main.js';
import { exportProject, projectOptions, PROJECT_FRAMEWORKS, PROJECT_LANGUAGES, PROJECT_LAYOUTS, zip, type ProjectInput } from '../src/codegen/project/index.js';
import { planProject } from '../src/codegen/project/plan.js';
import { webLocator } from '../src/codegen/project/printer.js';
import { uploadReader } from '../src/codegen/project/uploads.js';
import type { ElementTarget, TestCase } from '../src/model/actions.js';
import { closeBrowser } from '../src/recorder/browser.js';
import { startServer } from '../src/server/index.js';
import { appScenarios, by, NASTY, recordedScenarios, sharedSteps, slashes, step, UPLOADS, writtenScenarios } from './code-projects/scenarios.js';
import { bootServer, record, ROOT, settle, TMP, type Server } from './helpers.js';

const flows = sharedSteps();
const tests = [...recordedScenarios(), ...writtenScenarios(), ...appScenarios()].map((s) => s.test);
const input = (over: Partial<ProjectInput> = {}): ProjectInput => ({ ...projectOptions({}), tests, flows: (id) => flows.find((f) => f.id === id), ...over });
const text = (files: Record<string, string | Buffer>, match: RegExp) => Object.entries(files).filter(([f]) => match.test(f)).map(([, c]) => String(c)).join('\n');

/** Files of a zip, read from its directory. */
function unzip(b: Buffer): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const end = b.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  let at = b.readUInt32LE(end + 16);
  for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
    const [method, size, name, extra, comment, local] = [b.readUInt16LE(at + 10), b.readUInt32LE(at + 20), b.readUInt16LE(at + 28), b.readUInt16LE(at + 30), b.readUInt16LE(at + 32), b.readUInt32LE(at + 42)];
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const body = b.subarray(start, start + size);
    out[b.toString('utf8', at + 46, at + 46 + name)] = method === 8 ? inflateRawSync(body) : body;
    at += 46 + name + extra + comment;
  }
  return out;
}

test.describe('the files', () => {
  for (const framework of PROJECT_FRAMEWORKS) for (const layout of PROJECT_LAYOUTS) {
    test(`every sentence has exactly one step definition (${framework}, ${layout})`, () => {
      const plan = planProject({ tests, flows: (id) => flows.find((f) => f.id === id), framework, layout, projectName: 'All' });
      const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const patterns = plan.steps.map((d) => new RegExp(`^${d.parts.map((p) => (typeof p === 'string' ? esc(p) : 'text' in p ? '"(?:[^"\\\\]|\\\\.)*"' : '-?\\d+')).join('')}$`));
      const sentences = plan.features.flatMap((f) => f.scenarios.flatMap((s) => s.steps));
      expect(sentences.length).toBeGreaterThan(framework === 'appium' ? 200 : 150);
      for (const s of sentences) {
        const found = patterns.flatMap((p, i) => (p.test(s.text) ? [plan.steps[i].id] : []));
        expect(found, s.text).toEqual([s.def]);
      }
      // Nothing is written that no scenario uses.
      expect(new Set(sentences.map((s) => s.def)).size).toBe(plan.steps.length);
    });
  }

  test('changing the framework keeps the feature files, steps and page names', () => {
    const both = writtenScenarios().filter((s) => !s.not?.length).map((s) => s.test).concat(recordedScenarios().map((s) => s.test));
    for (const language of PROJECT_LANGUAGES) {
      const [a, b, c] = PROJECT_FRAMEWORKS.map((framework) => exportProject(input({ tests: both, language, framework })).files);
      const same = Object.keys(a).filter((f) => /\.feature$|[/_-]steps\b|Steps\.java$/.test(f));
      expect(same.length).toBeGreaterThan(30);
      for (const f of same) { expect(b[f], f).toBe(a[f]); expect(c[f], f).toBe(a[f]); }
    }
  });

  test('TypeScript and Python parse, whatever a test holds', () => {
    const dir = path.join(TMP, 'code-projects-py');
    rmSync(dir, { recursive: true, force: true });
    for (const framework of PROJECT_FRAMEWORKS) for (const layout of PROJECT_LAYOUTS) {
      for (const [f, c] of Object.entries(exportProject(input({ language: 'typescript', framework, layout })).files)) {
        if (!f.endsWith('.ts')) continue;
        const r = ts.transpileModule(String(c), { reportDiagnostics: true, fileName: f, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
        expect(r.diagnostics?.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')), f).toEqual([]);
      }
      for (const [f, c] of Object.entries(exportProject(input({ language: 'python', framework, layout })).files)) {
        if (!f.endsWith('.py')) continue;
        const to = path.join(dir, `${framework}-${layout}`, f);
        mkdirSync(path.dirname(to), { recursive: true });
        writeFileSync(to, c);
      }
    }
    if (spawnSync('python3', ['--version']).status !== 0) return;
    const r = spawnSync('python3', ['-I', '-W', 'error', '-m', 'compileall', '-q', dir], { encoding: 'utf8' });
    expect(`${r.stdout}${r.stderr}`).toBe('');
    expect(r.status).toBe(0);
  });

  test('one file of each kind', () => {
    const count = (files: object, m: RegExp) => Object.keys(files).filter((f) => m.test(f)).length;
    const java = exportProject(input({ layout: 'single', name: 'Tea shop', packageName: 'com.acme.shop' })).files;
    expect([count(java, /\.feature$/), count(java, /\/steps\//), count(java, /\/pages\//)]).toEqual([1, 1, 1]);
    expect(Object.keys(java)).toContain('src/test/java/com/acme/shop/pages/Locators.java');
    expect(Object.keys(java)).toContain('src/test/resources/features/tea_shop.feature');
    const python = exportProject(input({ layout: 'single', language: 'python' })).files;
    expect([count(python, /\.feature$/), count(python, /\/steps\/.*_?steps\.py$/)]).toEqual([1, 1]);
  });

  test('names from a test cannot break out of the generated files', () => {
    const name = '../../etc/x */ """ `${process.exit()}` \n@tag\nScenario: extra';
    const evil: TestCase = { ...tests[0], id: 'evil', name, actions: [step('click', { target: by('role', 'button', { name: `*/ """ '; drop\n@Given` }) }), step('fill', { target: by('label', '../../../up'), value: NASTY })] };
    for (const language of PROJECT_LANGUAGES) for (const layout of PROJECT_LAYOUTS) {
      const { files, folder } = exportProject(input({ tests: [evil], language, layout, name }));
      for (const f of [folder, ...Object.keys(files)]) expect(f).toMatch(/^(?!\/)(?!.*\.\.)[\w./-]+$/);
      const feature = text(files, /\.feature$/);
      expect(feature.match(/^\s*Scenario:/gm)).toHaveLength(1);
      expect(feature).not.toMatch(/^\s*@tag/m);
    }
  });

  test('secrets are named, never written', () => {
    const t: TestCase = { ...tests[0], variables: {}, actions: [step('fill', { target: by('label', 'Password'), value: 'typed-by-hand', secretVariable: 'SHOP_PASSWORD' })] };
    for (const language of PROJECT_LANGUAGES) {
      const { files } = exportProject(input({ tests: [t], language }));
      expect(text(files, /./)).not.toContain('typed-by-hand');
      expect(files['.env.example']).toContain('SHOP_PASSWORD=');
      expect(files['.gitignore']).toMatch(/^\.env$/m);
    }
  });

  test('says what it leaves out', () => {
    const selenium = exportProject(input({ framework: 'selenium' }));
    const said = selenium.warnings.map((w) => `${w.test}: ${w.message}`).join('\n');
    expect(said).toContain('Add an offer to the cart: Not exported. This is an Android app test. Choose Appium to export it.');
    expect(selenium.warnings.some((w) => w.gap)).toBe(true);
    expect(selenium.files['README.md']).toContain('Not exported');
    const windows = exportProject(input({ tests: [{ ...tests[0], platform: 'windows' }] }));
    expect(windows.stats.scenarios).toBe(0);
    expect(windows.warnings[0].message).toMatch(/Windows/);
  });

  test('checks the choices', () => {
    expect(projectOptions({ language: 'Python', framework: '', name: '  My  tests ' })).toMatchObject({ language: 'python', framework: 'selenium', layout: 'split', name: 'My tests', packageName: 'com.example.tests' });
    for (const bad of [{ language: 'ruby' }, { framework: 'cypress' }, { layout: 'x' }, { package: 'com.acme.' }, { package: '../x' }, { package: 'com.new.x' }, { package: 'a;b' }]) expect(() => projectOptions(bad), JSON.stringify(bad)).toThrow(/Choose one of|not a Java package/);
  });

  test('zip files open again, and hold only paths below their folder', () => {
    const files = { 'a/b.txt': 'x'.repeat(5000), 'a/zoë 🍵.txt': Buffer.from([0, 255, 1]), 'a/empty': '' };
    expect(Object.fromEntries(Object.entries(unzip(zip(files))).map(([f, c]) => [f, c.toString('hex')]))).toEqual(Object.fromEntries(Object.entries(files).map(([f, c]) => [f, Buffer.from(c).toString('hex')])));
    for (const bad of ['../x', 'a/../../x', '/x', 'a\\b']) expect(() => zip({ [bad]: '' }), bad).toThrow(/Not a path/);
  });

  test('attached files are read from the uploads folder only', () => {
    const root = path.join(TMP, 'code-project-uploads');
    rmSync(root, { recursive: true, force: true });
    mkdirSync(path.join(root, 'in'), { recursive: true });
    writeFileSync(path.join(root, 'secret.txt'), 'no');
    writeFileSync(path.join(root, 'in/cv.txt'), 'yes');
    symlinkSync(path.join(root, 'secret.txt'), path.join(root, 'in/link.txt'));
    const read = uploadReader(path.join(root, 'in'));
    expect(String(read(path.join(root, 'in/cv.txt')))).toBe('yes');
    for (const f of ['secret.txt', 'in/../secret.txt', 'in/link.txt', 'in', 'in/none.txt']) expect(read(path.join(root, f)), f).toBeUndefined();
  });
});

test('the short XPath of a recorded element finds that element', async () => {
  const { server, dataDir } = await bootServer('code-project-locators');
  const html = `<style>.up{text-transform:uppercase}</style><h1>Sign in to the shop</h1>
    <button class="up" id="a">Sign in</button><button id="b">Sign out</button><a href="#x" id="c">  Terms
      and <b>rules</b></a><label>Email <input id="d"></label><label for="e">Your phone</label><input id="e"><input id="f" placeholder="Search tea"><button id="g" aria-label="Close menu">x</button>
    <label><input type="checkbox" id="h"> Remember me</label><label>Size <select id="i"><option>S</option><option>M</option></select></label><ul><li id="j">Green tea</li><li>Black tea</li></ul><div role="button" tabindex="0" id="k">It's "loose"</div>
    <input type="submit" id="l" value="Send">
    <script>for (const e of document.querySelectorAll('[id]')) { e.mark = e.id; if (e.id !== 'e') e.removeAttribute('id'); }</script>`; // no ids to record, but known to the test
  try {
    const { createServer } = await import('node:http');
    const site = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html)).listen(0);
    const url = `http://localhost:${(site.address() as { port: number }).port}/`;
    const seen: string[] = [];
    await record(dataDir, async (page, s) => {
      await s.navigate(url);
      const ids = 'abcdefghijkl'.split('');
      for (const id of ids) {
        const before = s.actions.length;
        const el = await page.evaluateHandle((id) => [...document.querySelectorAll('body *')].find((e) => (e as Element & { mark?: string }).mark === id) as HTMLElement, id);
        await el.click();
        await settle(s);
        const target = (s.actions.slice(before).find((a) => a.target)?.target ?? undefined) as ElementTarget | undefined;
        if (!target) continue;
        const { main } = webLocator({ id: 1, target, platform: 'web', phrase: '', words: [], page: '' });
        const found = await page.evaluate(({ using, value, index }) => {
          const list = using === 'xpath' ? (() => { const r = document.evaluate(value, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); return Array.from({ length: r.snapshotLength }, (_, i) => r.snapshotItem(i) as Element); })() : [...document.querySelectorAll(value)];
          return (index === undefined ? list : [list[index]]).map((e) => (e as Element & { mark?: string }).mark);
        }, main);
        seen.push(`${id}: ${main.value}`);
        expect.soft(found, `${id}: ${main.value}`).toEqual([id]);
      }
    });
    site.close();
    expect(seen.length, seen.join('\n')).toBeGreaterThan(8);
    expect(seen).toContain(`b: //button[contains(normalize-space(), 'Sign out')]`);
  } finally { await server.close(); await closeBrowser(); }
});

test('healwright export --format project', async () => {
  const cwd = path.join(TMP, 'code-project-cli');
  rmSync(cwd, { recursive: true, force: true });
  mkdirSync(path.join(cwd, 'tests'), { recursive: true });
  for (const t of [...tests.slice(0, 3), ...writtenScenarios().map((s) => s.test).filter((t) => t.actions.some((a) => a.type === 'useFlow')), ...flows]) writeFileSync(path.join(cwd, 'tests', `${t.id}.json`), JSON.stringify(t));
  const run = async (...args: string[]) => {
    const out: string[] = []; const err: string[] = [];
    const code = await main(['export', 'tests', '--out', 'code', ...args], { out: (s: string) => out.push(s), err: (s: string) => err.push(s), cwd, env: {} } as Parameters<typeof main>[1]);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const first = await run('--format', 'project', '--language', 'typescript', '--framework', 'playwright', '--name', 'Tea');
  expect(first.code, first.err).toBe(0);
  expect(first.out).toContain('npm test');
  expect(JSON.parse(readFileSync(path.join(cwd, 'code/package.json'), 'utf8')).name).toBe('tea');
  expect((await run('--language', 'typescript', '--framework', 'playwright', '--name', 'Tea')).code).toBe(0); // the same export again is fine
  writeFileSync(path.join(cwd, 'code/settings.env'), 'BASE_URL=https://mine.example\n');
  const again = await run('--language', 'typescript', '--framework', 'playwright', '--name', 'Tea');
  expect(again.code).toBe(2);
  expect(again.err).toContain('settings.env');
  expect(readFileSync(path.join(cwd, 'code/settings.env'), 'utf8')).toContain('mine.example');
  expect((await run('--language', 'typescript', '--framework', 'playwright', '--name', 'Tea', '--overwrite')).code).toBe(0);
  expect(readFileSync(path.join(cwd, 'code/settings.env'), 'utf8')).not.toContain('mine.example');
  for (const bad of [['--language', 'ruby'], ['--format', 'json', '--language', 'java'], ['--package', 'x y']]) expect((await run(...bad)).code, bad.join(' ')).toBe(2);
});

test.describe('studio', () => {
  let server: Server;
  let base: string;
  const dataDir = path.join(TMP, 'data-code-projects');
  const post = (url: string, body: unknown, method = 'POST') => fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  test.beforeAll(async () => {
    if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
    rmSync(dataDir, { recursive: true, force: true });
    server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false });
    base = `http://localhost:${server.port}`;
    mkdirSync(path.join(dataDir, 'uploads/x'), { recursive: true });
    writeFileSync(path.join(dataDir, 'uploads/x/resume.txt'), readFileSync(path.join(UPLOADS, 'resume.txt')));
    const inUploads = (t: TestCase) => JSON.parse(JSON.stringify(t).split('"uploads/').join(`"${slashes(path.join(dataDir, 'uploads/x'))}/`)) as TestCase;
    for (const t of [...tests, ...flows]) server.store.saveTest({ ...inUploads(t), projectId: 'default' });
  });
  test.afterAll(async () => { await server?.close(); });

  test('API: files, zip, and who may have what', async () => {
    const url = '/api/workspaces/default/code-project';
    const testIds = tests.map((t) => t.id);
    const r = await post(url, { testIds, language: 'java', framework: 'playwright', name: 'Tea shop' });
    expect(r.status).toBe(200);
    const view = await r.json();
    expect(view.folder).toBe('tea-shop');
    expect(view.files.find((f: { path: string }) => f.path === 'test-files/resume.txt')).toEqual({ path: 'test-files/resume.txt', size: readFileSync(path.join(UPLOADS, 'resume.txt')).length });
    const z = await post(`${url}/zip`, { testIds, language: 'java', framework: 'playwright', name: 'Tea shop' });
    expect(z.headers.get('content-disposition')).toBe('attachment; filename="tea-shop.zip"');
    const files = unzip(Buffer.from(await z.arrayBuffer()));
    expect(Object.keys(files)).toEqual(view.files.map((f: { path: string }) => `tea-shop/${f.path}`));
    expect(String(files['tea-shop/test-files/resume.txt'])).toBe(readFileSync(path.join(UPLOADS, 'resume.txt'), 'utf8'));
    expect(String(files['tea-shop/pom.xml'])).toContain('com.microsoft.playwright');

    for (const bad of [{}, { testIds: [] }, { testIds: [1] }, { testIds, language: 'ruby' }, { testIds: [flows[0].id] }]) expect((await post(url, bad)).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    const other = await (await post('/api/workspaces', { name: 'Other' })).json();
    expect((await post(`/api/workspaces/${other.id}/code-project`, { testIds: [tests[0].id] })).status).toBe(404);
    await post('/api/workspaces/default/features', { features: { export: false } }, 'PUT');
    expect((await post(url, { testIds })).status).toBe(403);
    expect((await post(`${url}/zip`, { testIds })).status).toBe(403);
    await post('/api/workspaces/default/features', { features: { export: true } }, 'PUT');
  });

  test('page: choose tests, language and framework, read the code, download', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(`${base}/#/tests`);
      await page.getByLabel('Search tests').fill('who signed in'); // no scrolling to the row: a scroll closes its menu
      const row = page.getByTestId('test-row').filter({ hasText: 'Home shows who signed in' });
      await row.getByTestId('row-more').click();
      await page.getByTestId('row-export-project').click();
      await expect(page.getByTestId('export-count')).toHaveText(`1 of ${tests.length} selected`);
      await expect(page.getByTestId('export-path')).toHaveText(/^src\/test\/resources\/features\/.*\.feature$/);
      await expect(page.getByTestId('export-code')).toContainText('Scenario: Home shows who signed in');
      await page.getByTestId('export-python').click();
      await page.getByTestId('export-playwright').click();
      await page.getByTestId('export-single').click();
      await expect(page.getByTestId('export-run')).toContainText('behave');
      await page.getByTestId('export-files').getByRole('button', { name: 'locators.py' }).click();
      await expect(page.getByTestId('export-code')).toContainText('get_by_');
      await page.getByTestId('export-name').fill('Tea');
      await expect(page.getByTestId('export-run')).toContainText('cd tea');
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-download').click()]);
      expect(download.suggestedFilename()).toBe('tea.zip');
      expect(Object.keys(unzip(readFileSync(await download.path())))).toContain('tea/locators.py'.replace('locators.py', Object.keys(exportProject(input({ tests: [tests[0]], language: 'python', layout: 'single' })).files).find((f) => f.endsWith('locators.py'))!));
      await page.getByTestId('export-java').click();
      await page.getByTestId('export-package').fill('not a package');
      await expect(page.getByTestId('export-error')).toContainText('not a Java package');
      await expect(page.getByTestId('export-download')).toBeDisabled();
      await page.getByTestId('export-all').click();
      await expect(page.getByTestId('export-count')).toHaveText(`${tests.length} of ${tests.length} selected`);
    } finally { await browser.close(); }
  });
});
