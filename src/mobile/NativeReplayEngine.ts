import { writeFileSync } from 'node:fs';
import {
  assertKnownCheck, type Action, type ElementTarget, type ExecutionOptions, type SelectorCandidate, type StepResult, type TestCase,
} from '../model/actions.js';
import { WebDriverClient } from '../webdriver/client.js';
import { resolveAppiumUrl, sessionCapabilities } from './appium.js';
import { nativeSelectorLabel, toW3C } from './source.js';
import { swipeEnd } from './touch.js';
import { checkIdentity } from '../replay/identity.js';
import { BaseReplayEngine, UnsupportedStep, sleep, type BaseReplayDeps, type Look } from '../replay/BaseReplayEngine.js';
import { safeRegExp } from '../net/safeRegex.js';

export interface NativeReplayDeps extends BaseReplayDeps {
  /** Tests inject a client; otherwise one is made for the allowed Appium URL. */
  driver?: (serverUrl: string) => WebDriverClient;
}

/** Keys with a meaning on a phone, besides typing. */
const ANDROID_KEYCODES: Record<string, number> = { Home: 3, Back: 4, Enter: 66, Backspace: 67, Delete: 112, Tab: 61, Escape: 111, AppSwitch: 187, VolumeUp: 24, VolumeDown: 25, Search: 84 };
const W3C_KEYS: Record<string, string> = { Enter: '', Tab: '', Backspace: '', Delete: '', Escape: '', ArrowUp: '', ArrowDown: '', ArrowLeft: '', ArrowRight: '', Space: ' ' };

/**
 * Replays a native app test (platform android / ios) through Appium over W3C
 * WebDriver. The run itself is in BaseReplayEngine, shared with the other
 * engines; here are the app session, locators and gestures.
 */
export class NativeReplayEngine extends BaseReplayEngine<string, NativeReplayDeps> {
  private wd?: WebDriverClient;

  constructor(test: TestCase, options: ExecutionOptions, deps: NativeReplayDeps) {
    super(test, options, deps, { platform: 'native' });
  }

  private get platform() { return this.test.platform ?? 'android'; }

  protected async open() {
    const url = resolveAppiumUrl(this.test.app, this.deps.env);
    this.wd = this.deps.driver ? this.deps.driver(url) : new WebDriverClient(url);
    const caps = sessionCapabilities(this.test);
    this.log('info', `Starting ${caps.platformName} app session on ${this.wd.displayUrl}`);
    await this.wd.newSession(caps);
    const c = this.wd.capabilities;
    this.execution.device = [caps.platformName, c['appium:deviceName'] ?? c.deviceName ?? caps['appium:deviceName'], c['appium:platformVersion'] ?? c.platformVersion].filter(Boolean).join(' ');
    this.log('info', `App session started (${this.execution.device})`);
  }

  protected async close() { await this.wd?.deleteSession(); }

  protected async capture(_a: Action, file: string) {
    if (!this.wd?.sessionId) return undefined;
    writeFileSync(`${file}.png`, Buffer.from(await this.wd.screenshot(), 'base64'));
    return 'png';
  }

  protected override label(sel: SelectorCandidate) { return nativeSelectorLabel(sel); }

  protected async looks(t: ElementTarget, primaryOnly: boolean): Promise<Array<Look<string>>> {
    return (primaryOnly ? t.selectors.slice(0, 1) : t.selectors).map((sel, idx) => ({
      sel, idx,
      find: async () => {
        let by: ReturnType<typeof toW3C>;
        try { by = toW3C(sel, this.platform); } catch { return { count: 0, note: 'unsupported' }; }
        const els = await this.wd!.findElements(by.using, by.value);
        return { count: els.length, one: els.length === 1 ? els[0] : undefined, nth: (i: number) => els[i] };
      },
    }));
  }

  protected async identity(t: ElementTarget, sel: SelectorCandidate, el: string) {
    const names: string[] = [];
    for (const a of this.platform === 'android' ? ['content-desc', 'text'] : ['name', 'label', 'value']) {
      const v = await this.wd!.attribute(el, a).catch(() => null);
      if (v) names.push(v);
    }
    return checkIdentity(t, sel, { tag: t.tagName, role: t.role, type: t.inputType, names });
  }

  private async center(el: string) {
    const r = await this.wd!.rect(el);
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }

  private async screenCenter() {
    const r = await this.wd!.windowRect();
    return { x: r.width / 2, y: r.height / 2 };
  }

  private async pressKey(key: string, target?: string) {
    const wd = this.wd!;
    const parts = key.split('+');
    const k = parts[parts.length - 1];
    if (k === 'Back' || k === 'GoBack' || k === 'BrowserBack') { await wd.back(); return; }
    if (this.test.platform !== 'ios' && ANDROID_KEYCODES[k] !== undefined && !target) {
      await wd.execute('mobile: pressKey', [{ keycode: ANDROID_KEYCODES[k] }]);
      return;
    }
    const text = W3C_KEYS[k] ?? (k.length === 1 ? k : undefined);
    if (text === undefined) throw new UnsupportedStep(`Key "${key}" is not supported in native apps`);
    if (target) await wd.sendKeys(target, text); else await wd.keys(text);
  }

  protected async perform(a: Action, step: StepResult) {
    const wd = this.wd!;
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    const el = (t: ElementTarget) => this.locate(t, step, timeout, undefined, a);
    switch (a.type) {
      case 'tap': case 'click': await wd.click(await el(a.target)); break;
      case 'dblclick': { const p = await this.center(await el(a.target)); await wd.tap(p.x, p.y); await wd.tap(p.x, p.y); break; }
      case 'rightClick': case 'hover': { const p = await this.center(await el(a.target)); await wd.longPress(p.x, p.y); break; }
      case 'fill': {
        const v = this.value(a.secretVariable ? this.secret(a.secretVariable) : a.value);
        const e = await el(a.target);
        await wd.clear(e).catch(() => {});
        await wd.sendKeys(e, v);
        break;
      }
      case 'clear': await wd.clear(await el(a.target)); break;
      case 'press': await this.pressKey(a.key, a.target ? await el(a.target) : undefined); break;
      case 'check': case 'uncheck': {
        const e = await el(a.target);
        const on = (await wd.attribute(e, 'checked').catch(() => null)) === 'true' || (await wd.attribute(e, 'value').catch(() => null)) === '1';
        if (on !== (a.type === 'check')) await wd.click(e);
        break;
      }
      case 'swipe': {
        const from = a.target ? await this.center(await el(a.target)) : await this.screenCenter();
        await wd.swipe(from, swipeEnd(from, a.direction, a.distance), a.durationMs ?? 400);
        break;
      }
      case 'scroll': {
        // A recorded page scroll means "move the content by y": swipe the other way.
        const from = a.target ? await this.center(await el(a.target)) : await this.screenCenter();
        const dir = Math.abs(a.y) >= Math.abs(a.x) ? (a.y >= 0 ? 'up' : 'down') : (a.x >= 0 ? 'left' : 'right');
        await wd.swipe(from, swipeEnd(from, dir, Math.max(Math.abs(a.x), Math.abs(a.y)) || 300));
        break;
      }
      case 'navigate': await wd.openUrl(this.value(a.url)); break;
      case 'goBack': await wd.back(); break;
      case 'wait':
        if (a.wait === 'timeout') await sleep(a.ms ?? 1000);
        else if ((a.wait === 'elementVisible' || a.wait === 'elementHidden') && a.target) await this.waitFor(a.target, a.wait === 'elementVisible', timeout);
        else throw new UnsupportedStep(`Wait for ${a.wait} is not available in native apps`);
        break;
      case 'assert': await this.assert(a, step, timeout); break;
      default: throw new UnsupportedStep(`"${a.type}" steps are not available in native apps`);
    }
  }

  private async waitFor(t: ElementTarget, visible: boolean, timeout: number) {
    await this.poll(timeout, async () => (await this.isShown(t)) === visible, () => `Element ${t.accessibleName ?? t.tagName} did not become ${visible ? 'visible' : 'hidden'}`);
  }

  private async isShown(t: ElementTarget): Promise<boolean> {
    const { using, value } = toW3C(t.selectors[0], this.platform);
    const found = await this.wd!.findElements(using, value);
    if (!found.length) return false;
    return this.wd!.displayed(found[0]).catch(() => false);
  }

  private async assert(a: Extract<Action, { type: 'assert' }>, step: StepResult, timeout: number) {
    const as = a.assertion;
    assertKnownCheck(as);
    const wd = this.wd!;
    const neg = !!as.negate;
    if (as.kind === 'url' || as.kind === 'title') throw new UnsupportedStep(`${as.kind} assertions are for web pages; assert on an element instead`);
    if (!a.target) throw new UnsupportedStep('Assertion has no target element');
    const t = a.target;
    if (as.kind === 'hidden' || as.kind === 'visible') {
      const want = (as.kind === 'visible') !== neg;
      step.usedSelector = t.selectors[0];
      return this.waitFor(t, want, timeout);
    }
    if (as.kind === 'count') {
      const { using, value } = toW3C(t.selectors[0], this.platform);
      const n = Number(as.expected ?? 0);
      return this.poll(timeout, async () => ((await wd.findElements(using, value)).length === n) !== neg, () => `Expected ${neg ? 'not ' : ''}${n} element(s)`);
    }
    const e = await this.locate(t, step, timeout, undefined, a);
    const expected = this.value(as.expected ?? '');
    const matches = (actual: string, exact: boolean) => (as.regex ? safeRegExp(as.expected ?? '').test(actual) : exact ? actual === expected : actual.includes(expected));
    let last = '';
    const check = async (): Promise<boolean> => {
      switch (as.kind) {
        case 'containsText': case 'hasText': last = await wd.text(e); return matches(last.trim(), as.kind === 'hasText') !== neg;
        case 'value': last = (await wd.attribute(e, 'value').catch(() => null)) ?? (await wd.text(e)); return matches(last, true) !== neg;
        case 'attribute': last = String(await wd.attribute(e, as.attribute ?? '')); return matches(last, true) !== neg;
        case 'enabled': return (await wd.enabled(e)) !== neg;
        case 'disabled': return !(await wd.enabled(e)) !== neg;
        case 'checked': {
          const v = (await wd.attribute(e, 'checked').catch(() => null)) ?? (await wd.attribute(e, 'value').catch(() => null));
          return (v === 'true' || v === '1') !== neg;
        }
        default: return false;
      }
    };
    await this.poll(timeout, check, () => `Assertion ${neg ? 'not ' : ''}${as.kind}${as.expected !== undefined ? ` "${as.expected}"` : ''} failed${last ? `; actual: "${last.slice(0, 200)}"` : ''}`);
  }
}
