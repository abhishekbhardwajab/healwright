/**
 * What the code project tests export: 19 tests that healwright's recorder
 * recorded (recorded/*.json, from scenarios.spec.ts) and harder ones written
 * here, together using every kind of step.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Action, ElementTarget, NetworkRule, SelectorCandidate, TestCase } from '../../src/model/actions.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const UPLOADS = path.join(HERE, 'uploads');
/** A path that can go into JSON as it is, on Windows too. */
export const slashes = (p: string) => p.split(path.sep).join('/');
/** Address in the saved tests; replaced by the running app's. */
export const SITE = 'http://app.example';
/** The secret the scenarios use. */
export const SECRETS = { TEST_PASSWORD: 's3cret!' };

let n = 0;
let at = '';
export const step = (type: string, extra: object = {}) => ({ id: `s${++n}`, type, timestamp: 0, pageAlias: 'page', metadata: { url: at }, ...extra }) as unknown as Action;
export const by = (strategy: SelectorCandidate['strategy'], value: string, options?: SelectorCandidate['options'], extra: Partial<ElementTarget> = {}): ElementTarget => ({ tagName: 'BUTTON', selectors: [{ strategy, value, ...(options ? { options } : {}), score: 90 }], ...extra });
const label = (v: string) => by('label', v, undefined, { tagName: 'INPUT' });
const button = (name: string, extra: Partial<ElementTarget> = {}) => by('role', 'button', { name }, extra);
const gift = by('label', 'Gift wrap', undefined, { tagName: 'INPUT', inputType: 'checkbox' });
const id = (v: string) => by('testid', v, undefined, { tagName: 'P' });

const open = (p: string) => { at = SITE + p; return step('navigate', { url: at }); };
const fill = (target: ElementTarget, value: string) => step('fill', { target, value });
const secret = (target: ElementTarget) => step('fill', { target, value: '', secretVariable: 'TEST_PASSWORD' });
const click = (target: ElementTarget, extra: object = {}) => step('click', { target, ...extra });
const see = (target: ElementTarget, kind: string, expected?: string, extra: object = {}) => step('assert', { target, assertion: { kind, ...(expected === undefined ? {} : { expected }), ...extra } });
const pageIs = (kind: 'url' | 'title', expected: string, extra: object = {}) => step('assert', { assertion: { kind, expected, ...extra } });
const api = (method: string, p: string, extra: { body?: string; bodyType?: string; headers?: Record<string, string>; withCookies?: boolean } = {}, asserts: object[] = [], extract: object[] = []) => step('api', { request: { method, url: SITE + p, ...extra }, asserts, extract });

const make = (name: string, actions: Action[], extra: Partial<TestCase> = {}): TestCase => ({ id: name.replace(/\W+/g, '-').toLowerCase(), name, projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 1280, height: 800 }, variables: {}, actions, ...extra });

/** Shared steps with parameters, used by two tests. */
export function sharedSteps(): TestCase[] {
  at = `${SITE}/shop/sign-in`;
  return [make('Sign in', [step('navigate', { url: `${SITE}/shop/sign-in` }), fill(label('Email'), '${email}'), secret(label('Password')), click(button('Sign in'))], { id: 'flow-sign-in', kind: 'flow', variables: { email: 'default@tea.example' } } as Partial<TestCase>)];
}

export const NASTY = `It's "quoted" \\ back\\n $1 {x} <b> | # % é 日本 @tag 'x' */ \${ }`;

export interface Scenario {
  test: TestCase;
  /** recorded: made by the recorder; written: made for these tests. */
  from: 'recorded' | 'written';
  /** The recorded test fails on purpose, so the exported one must fail too. */
  fails?: boolean;
  /** Frameworks that cannot do it (the export says so, and leaves a part out). */
  not?: string[];
  /** Has a check that depends on the app reacting, so it must fail when the app is broken. */
  catches?: boolean;
}

export function writtenScenarios(): Scenario[] {
  const inner = { framePath: [{ selectors: [{ strategy: 'css', value: 'iframe[title="Outer"]', score: 60 }] }, { selectors: [{ strategy: 'css', value: 'iframe[name="inner"]', score: 60 }] }] } as Partial<ElementTarget>;
  const outer = { framePath: inner.framePath!.slice(0, 1) };
  const w = (test: TestCase, extra: Partial<Scenario> = {}): Scenario => ({ test, from: 'written', catches: true, ...extra });
  const rule = (r: Partial<NetworkRule>): NetworkRule => ({ id: `r${++n}`, url: '**/x', action: 'watch', ...r });
  return [
    w(make('Join with made-up data', [
      open('/shop/sign-up'), fill(label('Name'), '${fake.fullName}'), fill(label('Email'), '${fake.email}'), fill(label('Order code'), '${prefix}-${unique}'), click(button('Join')),
      see(id('hello'), 'hasText', 'Hello ${fake.fullName}'), see(id('email'), 'hasText', '${fake.email} / ${prefix}-${unique}'), see(id('email'), 'containsText', '^[a-z]+\\.[a-z]+\\.\\w{6}@example\\.com / TEA-\\w{8}$', { regex: true }),
    ], { variables: { prefix: 'TEA', unused: 'x' } })),
    w(make('Wrong password, for several people', [
      open('/shop/sign-in'), fill(label('Email'), '${email}'), fill(label('Password'), '${password}'), click(button('Sign in')), see(by('role', 'alert', undefined, { tagName: 'P' }), 'hasText', 'Wrong password for ${email}'),
    ], { dataRows: [{ email: 'ada@tea.example', password: 'x' }, { email: 'o\'brien|"é"@tea.example', password: 'a\\b | c' }, { email: 'zoë 🍵', password: ' ' }] } as Partial<TestCase>)),
    w(make('Home shows who signed in', [
      step('useFlow', { flowId: 'flow-sign-in', flowName: 'Sign in', params: { email: 'ada@tea.example' } }), open('/shop/home'), see(id('who'), 'hasText', 'Signed in as ada@tea.example'), pageIs('title', 'Home'), pageIs('url', `${SITE}/shop/home`),
    ])),
    w(make('Shared steps with other values', [
      step('useFlow', { flowId: 'flow-sign-in', flowName: 'Sign in', params: { email: '${who}@tea.example' } }), see(id('who'), 'containsText', '${who}@'),
    ], { variables: { who: 'grace' } })),
    w(make('Order through the API', [
      api('POST', '/shop/api/session', { bodyType: 'json', body: '{"email":"${who}@tea.example","password":"${secret.TEST_PASSWORD}"}' }, [
        { kind: 'status', op: 'equals', expected: '200' }, { kind: 'header', path: 'X-Shop', op: 'equals', expected: 'tea' }, { kind: 'json', path: 'ok', op: 'equals', expected: 'true' }, { kind: 'json', path: 'user.email', op: 'contains', expected: '${who}' },
        { kind: 'json', path: 'user.roles', op: 'contains', expected: 'admin' }, { kind: 'json', path: 'user.roles', op: 'notContains', expected: 'boss' }, { kind: 'json', path: 'user.age', op: 'greaterThan', expected: '40' }, { kind: 'json', path: 'user.age', op: 'lessThan', expected: '42' },
        { kind: 'json', path: 'user.note', op: 'notExists' }, { kind: 'json', path: 'items', op: 'length', expected: '2' }, { kind: 'json', path: 'items.length', op: 'equals', expected: '2' }, { kind: 'json', path: '$.items[1].name', op: 'equals', expected: 'Déjà "vu"' }, { kind: 'json', path: "items[0]['id']", op: 'notEquals', expected: '8' },
        { kind: 'json', path: 'items[0]', op: 'equals', expected: '{"name":"Assam","id":7}' }, { kind: 'body', op: 'matches', expected: '"roles":\\["buyer"' }, { kind: 'time', op: 'lessThan', expected: '20000' }, { kind: 'json', path: 'user', op: 'exists' },
      ]),
      api('DELETE', '/shop/api/orders'),
      api('POST', '/shop/api/orders', { bodyType: 'form', body: 'tea=Earl Grey & co&n=2' }, [{ kind: 'status', op: 'equals', expected: '201' }, { kind: 'json', path: 'got', op: 'contains', expected: 'tea=Earl' }, { kind: 'json', path: 'type', op: 'contains', expected: 'urlencoded' }], [{ variable: 'orderId', from: 'json', path: 'id' }]),
      open('/shop/home'), see(id('who'), 'hasText', 'Signed in as ${who}@tea.example'), see(id('orders'), 'hasText', '1 orders'),
      open('/shop/sign-up'), fill(label('Order code'), '${orderId}'), click(button('Join')), see(id('email'), 'containsText', '/ T-1'),
      { ...api('DELETE', '/shop/api/orders'), always: true } as Action,
    ], { variables: { who: 'lin' } })),
    w(make('Optional banner and a slow report', [
      open('/shop/banner?cookies'), { ...click(button('Accept cookies')), optional: true, timeoutMs: 1500 } as Action, open('/shop/banner'), { ...click(button('Accept cookies')), optional: true, timeoutMs: 1500 } as Action,
      click(button('Slow report')), { ...step('wait', { wait: 'elementVisible', target: by('text', 'ready', { exact: true }, { tagName: 'P' }) }), timeoutMs: 20000 } as Action, see(id('state'), 'hasText', 'ready'),
    ])),
    w(make('Alert, confirm and prompt', [
      open('/shop/dialogs'), click(button('Tell me'), { signals: { dialog: { type: 'alert', message: 'Hi', response: 'accept' } } }), click(button('Delete'), { signals: { dialog: { type: 'confirm', message: 'Sure?', response: 'dismiss' } } }),
      click(button('Delete'), { signals: { dialog: { type: 'confirm', message: 'Sure?', response: 'accept' } } }), click(button('Rename'), { signals: { dialog: { type: 'prompt', message: 'Name?', response: 'accept', promptText: 'Ada "Tea"' } } }),
      see(id('log'), 'hasText', 'told;kept;deleted;name=Ada "Tea";'),
    ])),
    w(make('Dates, colours, sliders and hidden checkboxes', [
      open('/shop/controls'), fill(label('Delivery day'), '2027-02-03'), fill(label('Colour'), '#ff8800'), fill(label('Strength'), '7'), step('check', { target: gift }), step('check', { target: by('role', 'checkbox', { name: 'Express' }, { tagName: 'DIV' }) }),
      step('select', { target: by('label', 'Extras', undefined, { tagName: 'SELECT' }), values: ['m', 'l'], labels: ['Milk', 'Lemon & honey'] }), fill(by('role', 'textbox', { name: 'Card message' }, { tagName: 'DIV', attributes: { role: 'textbox', 'aria-label': 'Card message' } }), 'Enjoy 🍵'),
      see(label('Delivery day'), 'value', '2027-02-03'), see(gift, 'checked'), see(by('role', 'textbox', { name: 'Card message' }, { tagName: 'DIV', attributes: { role: 'textbox', 'aria-label': 'Card message' } }), 'hasText', 'Enjoy 🍵'), see(id('log'), 'hasText', 'day=2027-02-03;colour=#ff8800;range=7;gift=true;express;extras=m,l;'),
      step('uncheck', { target: gift }), see(gift, 'checked', undefined, { negate: true }),
    ])),
    w(make('Every kind of check', [
      open('/shop/controls'), see(id('shout'), 'hasText', 'Special offer today'), see(id('shout'), 'containsText', 'offer today'), see(id('shout'), 'containsText', 'tomorrow', { negate: true }), see(id('shout'), 'hasText', '^Special.*today$', { regex: true }), see(id('shout'), 'hasText', '^x', { regex: true, negate: true }),
      see(by('role', 'button', { name: 'Pay', exact: true }), 'disabled'), see(button('Menu'), 'enabled'), see(by('css', 'body > ul > li', undefined, { tagName: 'LI' }), 'count', '3'), see(by('css', 'body > ul > li', undefined, { tagName: 'LI' }), 'count', '5', { negate: true }), see(by('text', 'Secret', { exact: true }, { tagName: 'P' }), 'hidden'), see(by('text', 'Nowhere', undefined, { tagName: 'P' }), 'visible', undefined, { negate: true }),
      see(by('role', 'link', { name: 'Echo page' }, { tagName: 'A' }), 'attribute', '/shop/echo', { attribute: 'href' }), see(by('role', 'link', { name: 'Echo page' }, { tagName: 'A' }), 'attribute', '^Go', { attribute: 'title', regex: true }), see(label('Strength'), 'value', '1'), see(label('Strength'), 'value', '\\d\\d', { regex: true, negate: true }),
      pageIs('title', 'Control', { regex: true }), pageIs('title', 'Other', { negate: true }), pageIs('url', '/controls$', { regex: true }), pageIs('url', `${SITE}/shop/home`, { negate: true }),
    ]), { catches: false }),
    w(make('Mouse, menus and scrolling', [
      open('/shop/controls'), step('hover', { target: button('Menu') }), click(by('role', 'link', { name: 'All teas' }, { tagName: 'A' })), step('dblclick', { target: button('Double') }), step('rightClick', { target: button('Context') }), click(button('Modified'), { modifiers: ['Shift'] }),
      step('scroll', { x: 0, y: 600 }), click(button('At the end')), see(id('log'), 'hasText', 'teas;double;context;shift=true;end;'),
    ])),
    w(make('Frames inside frames', [
      open('/shop/frames'), fill(by('label', 'Card', undefined, { tagName: 'INPUT', ...inner }), '4242'), click(button('Pay', inner)), see(by('role', 'status', undefined, { tagName: 'P', ...inner }), 'hasText', 'Paid with 4242'), see(by('text', 'Outer', { exact: true }, { tagName: 'P', ...outer }), 'visible'), see(by('role', 'heading', { name: 'Frames' }), 'visible'),
    ])),
    w(make('Download and a new tab', [
      open('/shop/files'), click(by('role', 'link', { name: 'Download invoice' }, { tagName: 'A' }), { signals: { download: 'invoice.csv' } }), click(by('role', 'link', { name: 'Open echo' }, { tagName: 'A' }), { signals: { popup: 'page1' } }),
      { ...fill(label('Say'), 'from tab two'), pageAlias: 'page1' } as Action, { ...click(button('Echo')), pageAlias: 'page1' } as Action, { ...see(id('out'), 'hasText', 'from tab two'), pageAlias: 'page1' } as Action,
      { ...step('closeTab'), pageAlias: 'page1' } as Action, see(by('text', 'Files page', undefined, { tagName: 'P' }), 'visible'),
    ]), { not: ['appium'] }),
    w(make(`Awkward text: ${NASTY}`, [
      open('/shop/echo'), fill(label('Say'), NASTY), fill(by('label', 'Notes', undefined, { tagName: 'TEXTAREA' }), 'one\ntwo\t"three"\\'), click(button('Echo')), see(id('out'), 'hasText', NASTY), see(id('notes-out'), 'hasText', JSON.stringify('one\ntwo\t"three"\\')), step('clear', { target: label('Say') }), see(label('Say'), 'value', ''),
    ])),
    w(make('Keyboard', [
      open('/shop/echo'), click(label('Say')), fill(label('Say'), 'abc'), step('press', { key: 'Control+a', target: label('Say') }), step('press', { key: 'Backspace' }), see(label('Say'), 'value', ''), fill(label('Say'), 'tea'), step('press', { key: 'Shift+T', target: label('Say') }), step('press', { key: 'Tab' }), step('press', { key: 'Tab' }), step('press', { key: 'Enter' }), see(id('out'), 'hasText', 'teaT'),
    ])),
    w(make('Buy on a phone', [
      open('/fixtures/mobile.html'), see(by('css', '#input-kind', undefined, { tagName: 'STRONG' }), 'hasText', 'touch'), step('tap', { target: button('Open menu') }), see(by('css', '#drawer', undefined, { tagName: 'DIV' }), 'visible'), step('swipe', { target: by('css', '#carousel', undefined, { tagName: 'DIV' }), direction: 'left', distance: 200 }), see(by('role', 'status', undefined, { tagName: 'P' }), 'hasText', 'Showing offer 2'),
      step('tap', { target: button('Add to cart') }), see(by('css', '#cart-status', undefined, { tagName: 'P' }), 'hasText', 'Cart: 1'), step('snapshot', { name: 'Phone cart' }),
    ], { device: { name: 'Pixel 7' } } as Partial<TestCase>), { not: ['appium'] }),
    w(make('Stock when the API answers something else', [
      open('/shop/stock'), click(button('Load')), see(id('stock'), 'hasText', '0 boxes'),
    ], { network: [rule({ url: '**/shop/api/stock', action: 'mock', contentType: 'application/json', body: '{"tea":0}', note: 'sold out', expectCalled: true }), rule({ url: '/api\\/track$/', action: 'block', method: 'POST' }), rule({ url: '**/nothing/**', action: 'delay', delayMs: 10 })] }), { not: ['selenium', 'appium'] }),
    w(make('Stock when the API is slow or fails', [
      open('/shop/stock'), click(button('Load')), see(id('stock'), 'hasText', 'Error 503'),
    ], { network: [rule({ url: '**/shop/api/stock', action: 'fail', status: 503 }), rule({ url: '**/shop/api/stock', action: 'delay', delayMs: 300 })] }), { not: ['selenium', 'appium'] }),
  ];
}

/** An Android app: the login, offers and cart of tests/fake-appium.ts. */
export function appScenarios(): Scenario[] {
  const el = (strategy: SelectorCandidate['strategy'], value: string, cls = 'TextView', extra: Partial<ElementTarget> = {}): ElementTarget => ({ tagName: `android.widget.${cls}`, selectors: [{ strategy, value, score: 90 }], ...extra });
  const user = el('id', 'com.demo:id/username', 'EditText');
  const pass = el('id', 'com.demo:id/password', 'EditText');
  const login = el('accessibilityId', 'login', 'Button', { text: 'LOG IN' });
  const cart = el('id', 'com.demo:id/cart');
  const offers = el('id', 'com.demo:id/offers', 'HorizontalScrollView');
  const terms = el('id', 'com.demo:id/terms', 'CheckBox');
  const app = { platform: 'android', app: { capabilities: { 'appium:deviceName': 'Emulator', 'appium:appPackage': 'com.demo', 'appium:appActivity': '.Main' } } } as Partial<TestCase>;
  const signIn = [fill(user, 'alice'), fill(pass, 'pw123'), step('tap', { target: login })];
  return ([
    make('Add an offer to the cart', [...signIn, see(el('id', 'com.demo:id/welcome'), 'hasText', 'Welcome, alice'), step('swipe', { target: offers, direction: 'left', distance: 400 }), see(el('xpath', "//android.widget.TextView[@text='Offer 2 of 3']"), 'visible'),
      click(el('xpath', "//android.widget.TextView[@text='Add to cart']")), see(cart, 'hasText', 'Cart: 1'), see(cart, 'containsText', '^Cart: \\d$', { regex: true })], app),
    make('Wrong app password', [fill(user, 'alice'), fill(pass, 'nope'), click(login), see(el('id', 'com.demo:id/error'), 'containsText', 'Wrong username'), see(el('id', 'com.demo:id/welcome'), 'hidden')], app),
    make('Choose to get deals by email', [...signIn, step('check', { target: terms }), see(terms, 'checked'), step('uncheck', { target: terms }), see(terms, 'checked', undefined, { negate: true }), see(terms, 'attribute', 'true', { attribute: 'clickable' }), step('snapshot', { name: 'Deals' })], app),
    make('Back from the home screen', [...signIn, see(cart, 'visible'), step('press', { key: 'Back' }), see(login, 'visible'), step('swipe', { direction: 'up', distance: 300 })], app),
    make('Expect too much of the cart', [...signIn, see(cart, 'hasText', 'Cart: 5')], app),
  ]).map((test, i) => ({ test, from: 'written', ...(i === 4 ? { fails: true } : {}) }));
}

export function recordedScenarios(): Scenario[] {
  return readdirSync(path.join(HERE, 'recorded')).sort().map((f) => {
    const test = JSON.parse(readFileSync(path.join(HERE, 'recorded', f), 'utf8')) as TestCase;
    const fails = /^12-/.test(f);
    // 07 navigates with real links and only checks where it is; the others wait for the page to react to a click.
    return { test, from: 'recorded', ...(fails ? { fails } : {}), catches: !fails };
  });
}

/** The same tests for an app that runs somewhere else. */
export function atAddress<T>(v: T, url: string): T {
  return JSON.parse(JSON.stringify(v).split(SITE).join(url).split('"uploads/').join(`"${slashes(UPLOADS)}/`)) as T;
}
