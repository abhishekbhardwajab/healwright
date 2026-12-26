/**
 * The Test data page: reading the files people have (CSV, text, XML, JSON,
 * Excel), tables shared by tests, connecting columns to steps, and running a
 * test once per row.
 */
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { columnName, importData } from '../src/data/import.js';
import { columnsOf, toCsv } from '../src/data/csv.js';
import { columnOf, dataFields, matchByName, withValue } from '../src/data/connect.js';
import { loadRowsFile } from '../src/data/rows.js';
import type { Action, TestCase } from '../src/model/actions.js';
import { bootServer, ROOT } from './helpers.js';

const EXAMPLES = path.join(ROOT, 'examples/test-data');
const read = (data: string, name?: string, o = {}) => importData({ name, data }, o);

test('the same customers from CSV, text, XML, JSON and Excel', async () => {
  const file = (n: string) => importData({ name: n, data: new Uint8Array(readFileSync(path.join(EXAMPLES, n))) });
  const csv = await file('customers.csv');
  expect(csv).toMatchObject({ format: 'csv', separator: ',', header: true, columns: ['Full_name', 'Email', 'Country', 'Plan'] });
  expect(csv.rows[2]).toEqual({ Full_name: "O'Neil, Sam", Email: 'sam@example.com', Country: 'us', Plan: 'team' });
  expect(csv.notes).toEqual(['Renamed so they work inside ${…}: "Full name" is now Full_name.']);
  const txt = await file('customers.txt');
  expect(txt).toMatchObject({ format: 'text', separator: '\t', rows: csv.rows });
  const xml = await file('customers.xml');
  expect(xml).toMatchObject({ format: 'xml', columns: ['plan', 'fullName', 'email', 'address.country'] });
  expect(xml.rows[2]).toEqual({ plan: 'team', fullName: "O'Neil, Sam", email: 'sam@example.com', 'address.country': 'us' });
  const json = await file('customers.json');
  expect(json.rows[2]).toEqual(xml.rows[2]);
  const xlsx = await file('customers.xlsx');
  expect(xlsx).toMatchObject({ format: 'excel', sheet: 'Customers', sheets: ['Customers', 'Accounts'] });
  expect(xlsx.rows[2]).toEqual({ Full_name: "O'Neil, Sam", Email: 'sam@example.com', Country: 'us', Plan: 'team', Joined: '2026-12-03', Orders: '3' });
  expect((await importData({ name: 'customers.xlsx', data: new Uint8Array(readFileSync(path.join(EXAMPLES, 'customers.xlsx'))) }, { sheet: 'Accounts' })).rows).toEqual([{ user: 'ann', role: 'admin' }]);
  expect((await file('emails.txt')).rows).toEqual([{ value: 'mia@example.com' }, { value: 'ravi@example.com' }, { value: 'sam@example.com' }]);
  expect((await loadRowsFile(path.join(EXAMPLES, 'customers.xml'))).rows).toHaveLength(3);
});

test('text files: separators, headings, lists and name=value', async () => {
  expect((await read('a|b\n1|2\n3|4', 'x.txt')).rows).toEqual([{ a: '1', b: '2' }, { a: '3', b: '4' }]);
  expect((await read('sep=;\nname;price\nTea;1,50\nMilk;0,99', 'x.csv')).rows[0]).toEqual({ name: 'Tea', price: '1,50' });
  const bare = await read('bob,bob@example.com\nann,ann@example.com', 'x.csv');
  expect(bare).toMatchObject({ header: false, columns: ['column_1', 'column_2'] });
  expect(bare.rows).toHaveLength(2);
  expect(bare.notes[0]).toContain('The first line looks like data');
  expect((await read('bob,bob@example.com\nann,ann@example.com', 'x.csv', { header: true })).rows).toHaveLength(1);
  expect((await read('user=ann\npassword=a=b\n\nuser=bob\npassword=x', 'x.txt')).rows).toEqual([{ user: 'ann', password: 'a=b' }, { user: 'bob', password: 'x' }]);
  expect((await read('# staging\nuser: ann\nurl: https://x.test/a', 'x.txt')).rows).toEqual([{ user: 'ann', url: 'https://x.test/a' }]);
  expect((await read('color\nred\ngreen', 'x.txt', { header: true })).rows).toEqual([{ color: 'red' }, { color: 'green' }]);
  expect((await read('a,a,\n1,2,3', 'x.csv', { header: true })).rows).toEqual([{ a: '1', a_2: '2', column_3: '3' }]);
  // Files from older Windows programs, and Excel's "Unicode text".
  expect((await importData({ name: 'x.csv', data: new Uint8Array([...Buffer.from('city,n\nMontr'), 0xe9, ...Buffer.from('al,1')]) })).rows).toEqual([{ city: 'Montréal', n: '1' }]);
  expect((await importData({ name: 'x.txt', data: new Uint8Array(Buffer.from('\uFEFFcity\tn\nMontréal\t1', 'utf16le')) })).rows).toEqual([{ city: 'Montréal', n: '1' }]);
  expect(columnName('Prénom du client')).toBe('Prenom_du_client');
  expect(columnName('user-name')).toBe('user-name');
  expect(columnName('__proto__')).toBe('proto');
});

test('XML and JSON in the shapes tools write', async () => {
  const rows = async (s: string) => (await read(s)).rows;
  expect(await rows('<r><meta><v>1</v></meta><users><user id="1"><n>A &amp; B</n></user><user id="2"><n><![CDATA[<b>]]></n></user></users></r>')).toEqual([{ id: '1', n: 'A & B' }, { id: '2', n: '<b>' }]);
  expect(await rows('<emails><email>a@x.test</email><email>b@x.test</email></emails>')).toEqual([{ email: 'a@x.test' }, { email: 'b@x.test' }]);
  expect(await rows('<config><user>ann</user><phone>1</phone><phone>2</phone></config>')).toEqual([{ user: 'ann', phone: '1', phone_2: '2' }]);
  expect(await rows('<u:list xmlns:u="urn:x"><u:item price="5" /><u:item price="6"/></u:list>')).toEqual([{ price: '5' }, { price: '6' }]);
  // Entities of a DOCTYPE are not expanded and nothing is loaded.
  expect(await rows('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a><b>&x;</b><c>1</c></a>')).toEqual([{ b: '&x;', c: '1' }]);
  await expect(read('<a>\n<b>1</a>')).rejects.toThrow('This XML is broken on line 2: </a> closes <b>');
  await expect(read('<a><b>1</b>')).rejects.toThrow('<a> is never closed');
  expect(await rows('[{"a":1,"b":{"c":null,"d":[1,2]}},{"a":true}]')).toEqual([{ a: '1', 'b.c': '', 'b.d': '[1,2]' }, { a: 'true', 'b.c': '', 'b.d': '' }]);
  expect(await rows('{"a":1}\n{"a":2}')).toEqual([{ a: '1' }, { a: '2' }]);
  expect(await rows('["x","y"]')).toEqual([{ value: 'x' }, { value: 'y' }]);
  await expect(read('{"a":')).rejects.toThrow('This JSON is broken');
});

test('files that cannot be used say why, and nothing is dropped silently', async () => {
  await expect(read('  ')).rejects.toThrow('There is nothing in it');
  await expect(read('a,b', 'x.csv')).rejects.toThrow('only one line');
  await expect(importData({ name: 'x.xls', data: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]) })).rejects.toThrow('old Excel file');
  await expect(importData({ name: 'x.xlsx', data: new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]) })).rejects.toThrow('could not be read');
  await expect(importData({ name: 'x.txt', data: new Uint8Array([1, 0, 2, 0]) })).rejects.toThrow('not a text file');
  const many = ['n', ...Array.from({ length: 600 }, (_, i) => `r${i}`)].join('\n');
  await expect(read(many, 'x.csv', { header: true })).rejects.toThrow('There are 600 rows; the limit is 500');
  const cut = await read(many, 'x.csv', { header: true, cut: true });
  expect(cut.rows).toHaveLength(500);
  expect(cut.notes[0]).toContain('Only the first 500 of 600 rows');
  expect((await read(`a,b\n${'x'.repeat(2001)},1`, 'x.csv')).notes[0]).toContain('got shortened');
  const rows = [{ a: 'x, "y"\nz', b: '' }];
  expect((await read(toCsv(rows), 'x.csv')).rows).toEqual(rows);
  expect(columnsOf([{ a: '1' }, { b: '2' }])).toEqual(['a', 'b']);
});

const target = (label: string) => ({ tagName: 'INPUT', selectors: [{ strategy: 'label' as const, value: label, score: 80 }] });
const step = (id: string, a: object) => ({ id, timestamp: 0, pageAlias: 'page', metadata: { url: 'http://x.test' }, ...a }) as unknown as Action;

test('columns connect to steps by name, and a password step gives up its recorded secret', () => {
  const steps = [
    step('1', { type: 'fill', target: target('Email address'), value: 'a@x.test' }),
    step('2', { type: 'fill', target: target('Password'), value: '••••••', secretVariable: 'PASSWORD' }),
    step('3', { type: 'select', target: target('Country'), values: ['ca'], labels: ['Canada'] }),
    step('4', { type: 'click', target: target('Go') }),
    step('5', { type: 'assert', target: target('Email'), assertion: { kind: 'containsText', expected: 'Welcome' } }),
  ];
  const fields = dataFields(steps);
  expect(fields.map((f) => [f.index, f.kind, f.label])).toEqual([[0, 'type', 'Email address'], [1, 'type', 'Password'], [2, 'choose', 'Country'], [4, 'check', 'Email']]);
  expect(matchByName(fields, ['mail', 'pwd', 'address.country', 'x'])).toEqual({ 1: 'mail', 2: 'pwd', 3: 'address.country' });
  expect(withValue(steps[1], '${pwd}')).not.toHaveProperty('secretVariable');
  expect(withValue(steps[2], '${c}')).toMatchObject({ values: ['${c}'] });
  expect(columnOf('${a}', ['a'])).toBe('a');
  expect(columnOf('x ${a}', ['a'])).toBeUndefined();
});

test('API: a table feeds the tests that use it, and stays inside its workspace', async () => {
  const { server } = await bootServer('test-data-api');
  try {
    const call = async (method: string, url: string, body?: unknown) => {
      const r = await fetch(`http://localhost:${server.port}/api${url}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => undefined) };
    };
    const sets = '/workspaces/default/data-sets';
    const t = (await call('POST', '/tests', { name: 'Sign up', actions: [step('1', { type: 'fill', target: target('Email'), value: '${email}' })] })).body as TestCase;
    const made = await call('POST', sets, { name: 'People', rows: [{ email: 'a@x.test' }], source: { fileName: 'p.csv', format: 'csv' } });
    expect(made.status).toBe(200);
    const id = made.body.id;
    expect((await call('POST', sets, { name: 'people', rows: [{ a: '1' }] })).status).toBe(400);
    expect((await call('POST', sets, { name: 'Empty', rows: [] })).status).toBe(400);
    expect((await call('POST', sets, { name: 'Big', rows: Array.from({ length: 500 }, () => ({ a: 'x'.repeat(2000), b: 'y'.repeat(1000) })) })).body.error).toContain('larger than 1 MB');

    expect((await call('PUT', `/tests/${t.id}/data-set`, { dataSetId: id })).body).toMatchObject({ dataSetId: id, dataRows: [{ email: 'a@x.test' }] });
    expect((await call('GET', sets)).body).toMatchObject([{ name: 'People', columns: ['email'], rowCount: 1, usedBy: [{ id: t.id, name: 'Sign up' }] }]);
    expect((await call('GET', '/tests?view=list&workspaceId=default')).body[0].dataRowCount).toBe(1);

    // New rows and a renamed column reach the test, steps included.
    const patched = await call('PATCH', `${sets}/${id}`, { rows: [{ mail: 'b@x.test' }, { mail: 'c@x.test' }], renamed: { email: 'mail' } });
    expect(patched.status).toBe(200);
    const now = (await call('GET', `/tests/${t.id}`)).body;
    expect(now.dataRows).toHaveLength(2);
    expect(now.actions[0].value).toBe('${mail}');
    expect((await call('PATCH', `${sets}/${id}`, { name: 'x', baseUpdatedAt: made.body.updatedAt })).status).toBe(409);

    // Saving the same rows keeps the link, other rows end it; nobody can set the link through the test itself.
    expect((await call('PUT', `/tests/${t.id}`, { dataRows: now.dataRows })).body.dataSetId).toBe(id);
    expect((await call('PUT', `/tests/${t.id}`, { dataRows: [{ mail: 'own' }] })).body.dataSetId).toBeUndefined();
    expect((await call('PUT', `/tests/${t.id}`, { dataSetId: id })).body.dataSetId).toBeUndefined();

    // Another workspace neither sees nor uses it; a test that moves there keeps only the rows.
    const other = (await call('POST', '/workspaces', { name: 'Other' })).body.id;
    expect((await call('GET', `/workspaces/${other}/data-sets/${id}`)).status).toBe(404);
    await call('PUT', `/tests/${t.id}/data-set`, { dataSetId: id });
    const moved = (await call('POST', `/tests/${t.id}/share`, { workspaceId: other, mode: 'move' })).body;
    expect(moved.dataSetId).toBeUndefined();
    expect(moved.dataRows).toHaveLength(2);
    expect((await call('PUT', `/tests/${t.id}/data-set`, { dataSetId: id })).status).toBe(404);
    expect((await call('DELETE', `${sets}/${id}`)).status).toBe(200);
    expect((await call('GET', sets)).body).toEqual([]);
    await call('PUT', '/workspaces/default/features', { features: { data: false } });
    expect((await call('GET', sets)).status).toBe(403);
  } finally { await server.close(); }
});

test('studio: upload a file, connect it to a recorded test, run every row, and change the table', async ({ page }) => {
  test.setTimeout(120_000);
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  const { server, base } = await bootServer('test-data-ui');
  try {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const form = `${base}/form.html`;
    const s = (id: string, a: object) => ({ ...step(id, a), metadata: { url: form } });
    const made = await (await fetch(`http://localhost:${server.port}/api/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: 'Register a customer', actions: [
        s('1', { type: 'navigate', url: form }),
        s('2', { type: 'fill', target: target('Full name'), value: 'Bob' }),
        s('3', { type: 'fill', target: target('Email'), value: 'bob@example.com' }),
        s('4', { type: 'select', target: target('Country'), values: ['ca'] }),
        s('5', { type: 'click', target: { tagName: 'BUTTON', role: 'button', accessibleName: 'Create account', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Create account' }, score: 90 }] } }),
        s('6', { type: 'assert', target: { tagName: 'PRE', selectors: [{ strategy: 'testid', value: 'summary', score: 95 }] }, assertion: { kind: 'containsText', expected: 'bob@example.com' } }),
      ],
    }) })).json() as TestCase;
    const saved = async () => (await (await fetch(`http://localhost:${server.port}/api/tests/${made.id}`)).json()) as TestCase;

    await page.setViewportSize({ width: 1400, height: 950 });
    await page.goto(`http://localhost:${server.port}/`);
    await page.getByTestId('nav-data').click();
    await expect(page.getByTestId('data-empty')).toBeVisible();

    // A file that cannot be read says so; the next one can.
    await page.getByTestId('data-file').setInputFiles({ name: 'broken.xml', mimeType: 'text/xml', buffer: Buffer.from('<a><b></a>') });
    await expect(page.getByTestId('import-error')).toContainText('This XML is broken on line 1');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('data-file').setInputFiles(path.join(EXAMPLES, 'customers.xlsx'));
    await expect(page.getByTestId('import-summary')).toContainText('Excel: 3 rows with 6 columns');
    await expect(page.getByTestId('import-name')).toHaveValue('customers');
    await page.getByTestId('import-save').click();
    await expect(page.getByTestId('data-row')).toHaveCount(3);

    // Connect it: three boxes by name, the check by hand.
    await page.getByTestId('data-use').click();
    await expect(page.getByTestId('data-not-connected')).toBeVisible();
    await page.getByTestId('data-match').click();
    await expect(page.getByTestId('data-field-column').nth(1)).toHaveValue('Email');
    await page.getByTestId('data-field-column').nth(3).selectOption('Email');
    await expect.poll(async () => (await saved()).actions.map((a) => (a.type === 'fill' ? a.value : a.type === 'select' ? a.values[0] : a.type === 'assert' ? a.assertion.expected : '')))
      .toEqual(['', '${Full_name}', '${Email}', '${Country}', '', '${Email}']);

    await page.getByTestId('data-run-rows').click();
    await expect(page.getByTestId('row-runs-summary')).toHaveText('3 of 3 rows passed', { timeout: 60_000 });

    // Change a cell and rename a column: saved by itself, and the test follows.
    await page.getByLabel('Country in row 2').fill('zz');
    await page.getByTestId('data-column').nth(1).fill('Mail address');
    await page.getByTestId('data-column').nth(1).press('Enter');
    await expect(page.getByTestId('data-column').nth(1)).toHaveValue('Mail_address');
    await expect(page.getByTestId('data-state')).toHaveText('Saved');
    await expect.poll(async () => { const t = await saved(); return [t.dataRows![1].Country, t.actions[2].type === 'fill' && t.actions[2].value]; }).toEqual(['zz', '${Mail_address}']);
    await expect(page.getByTestId('data-field-column').nth(1)).toHaveValue('Mail_address');

    // The row that cannot work fails, the others go on; its run opens in the Recorder.
    await page.getByTestId('data-run-rows').click();
    await expect(page.getByTestId('row-runs-summary')).toHaveText('2 of 3 rows passed', { timeout: 60_000 });
    const bad = page.getByTestId('row-run').nth(1);
    await expect(bad).toContainText('failed');
    await expect(bad).toContainText('Step 4');
    await bad.getByRole('button', { name: 'Open' }).click();
    await expect(page.getByTestId('results')).toContainText('row 2: Ravi Kumar');

    // In the Recorder the rows are shown, and changed on the page they come from.
    await page.getByTestId('tab-steps').click();
    await page.getByTestId('data-rows').locator('summary').click();
    await expect(page.getByTestId('data-rows-csv')).toHaveAttribute('readonly', '');
    await expect(page.getByTestId('run-all-rows')).toHaveText('Run all 3 rows');
    await page.getByTestId('open-data-page').click();

    // Remove, undo, replace from another kind of file, type one, delete.
    await page.getByRole('button', { name: 'Remove row 1' }).click();
    await expect(page.getByTestId('data-row')).toHaveCount(2);
    await page.getByTestId('data-undo').click();
    await expect(page.getByTestId('data-row')).toHaveCount(3);
    await expect(page.getByTestId('data-state')).toHaveText('Saved');
    await page.getByTestId('data-replace').setInputFiles(path.join(EXAMPLES, 'customers.xml'));
    await page.getByTestId('import-save').click();
    await expect(page.getByTestId('data-column').nth(3)).toHaveValue('address.country');
    await page.getByTestId('data-paste').click();
    await page.getByTestId('data-text').fill('mia@example.com\nravi@example.com');
    await page.getByTestId('import-header').check();
    await expect(page.getByTestId('import-summary')).toContainText('1 row with 1 column');
    await page.getByTestId('import-header').uncheck();
    await page.getByTestId('import-name').fill('Emails');
    await page.getByTestId('import-save').click();
    await expect(page.getByTestId('data-item')).toHaveCount(2);
    await expect(page.getByTestId('data-name')).toHaveValue('Emails');
    await expect(page.getByTestId('data-replaces')).toContainText('replaces the 3 data rows');
    await page.getByTestId('data-delete').click();
    await page.getByTestId('data-delete-confirm').click();
    await expect(page.getByTestId('data-item')).toHaveCount(1);
    expect(errors).toEqual([]);
  } finally { await server.close(); }
});
