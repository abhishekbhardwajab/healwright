import { writeFileSync } from 'node:fs';
import {
  assertKnownCheck, describeAction, type Action, type ElementTarget, type ExecutionOptions, type SelectorCandidate, type StepResult, type TestCase,
} from '../model/actions.js';
import { selectorLabel } from '../selectors/locator.js';
import { HealRejected, MIN_HEAL_CONFIDENCE } from '../ai/heal.js';
import { incompatibility, riskFlags } from '../ai/guard.js';
import { WebDriverError } from '../webdriver/client.js';
import { WindowsDriverClient } from './webdriver.js';
import { parseUiaXml, rankDesktopSelectors, roleOf, snapshotUia, toW3c } from './uia.js';
import { webdriverKeys } from './keys.js';
import { appLabel, checkAppAllowed, desktopCapabilities, driverUrl } from './app.js';
import { checkIdentity } from '../replay/identity.js';
import { BaseReplayEngine, UnsupportedStep, sleep, type AiPick, type BaseReplayDeps, type Field, type Look } from '../replay/BaseReplayEngine.js';
import type { RecoveryStep } from '../exceptions/types.js';
import { safeRegExp } from '../net/safeRegex.js';

export interface DesktopDeps extends BaseReplayDeps {
  /**
   * Apps the studio may launch, as full paths or exe names (case-insensitive).
   * Set by the studio server from WINDOWS_APPS; unset = any app (CLI runs of your own tests).
   */
  allowedApps?: string[];
  /** Driver URL used when the test does not name one (or when test URLs are not trusted). */
  driverUrl?: string;
  /** Honour test.app.serverUrl. Off on the studio server, so a shared test cannot point it at another host. */
  trustTestDriverUrl?: boolean;
  /** Test seam. */
  fetch?: typeof fetch;
}

/**
 * Replays a Windows desktop test through a WebDriver-speaking Windows driver
 * (WinAppDriver, Appium Windows / NovaWindows driver). The run itself is in
 * BaseReplayEngine, shared with the other engines. It heals like web tests:
 *
 *   1. recorded fallback locators (AutomationId → control type + Name → Name → ClassName → XPath),
 *   2. AI healing over a snapshot of the UI Automation tree, gated by the same
 *      prompt-injection guard and producing the same reviewable HealProposals.
 */
export class DesktopReplayEngine extends BaseReplayEngine<string, DesktopDeps> {
  private readonly url: string;
  private wd: WindowsDriverClient;

  constructor(test: TestCase, options: ExecutionOptions, deps: DesktopDeps) {
    super(test, options, deps, { platform: 'desktop' });
    this.url = (deps.trustTestDriverUrl !== false && test.app?.serverUrl) || deps.driverUrl || driverUrl();
    this.wd = new WindowsDriverClient(this.url, { fetch: deps.fetch });
  }

  protected async open() {
    if (!this.test.app) throw new Error('This Windows test has no app set. Add the app path (or a window title to attach to) in the test settings.');
    const caps = desktopCapabilities(this.test.app);
    checkAppAllowed(caps, this.deps.allowedApps);
    await this.startSession(caps);
  }

  protected async close() {
    if (!this.wd.sessionId) return;
    if (this.test.app?.capabilities['healwright:closeApp'] !== false) await this.wd.closeWindow();
    await this.wd.deleteSession();
  }

  protected async capture(_a: Action, file: string) {
    if (!this.wd.sessionId) return undefined;
    const png = Buffer.from(await this.wd.screenshot(), 'base64');
    if (!png.length) return undefined;
    writeFileSync(`${file}.png`, png);
    return 'png';
  }

  protected override async recoverOne(r: RecoveryStep, a: Action, dir: string, label: string): Promise<string> {
    if (r.do !== 'pressKey') return super.recoverOne(r, a, dir, label);
    await this.wd.keys(webdriverKeys(r.key));
    return 'done';
  }

  /** Launch the app, or attach to a running window by title (healwright:attachWindow). */
  private async startSession(caps: Record<string, unknown>) {
    const attach = caps['healwright:attachWindow'];
    if (typeof attach === 'string' && attach) {
      const root = new WindowsDriverClient(this.url, { fetch: this.deps.fetch });
      await root.newSession({ ...caps, app: 'Root' });
      try {
        let handle: string | null = null;
        for (const id of await root.findElements('tag name', 'Window')) {
          const name = (await root.attribute(id, 'Name')) ?? '';
          if (name.toLowerCase().includes(attach.toLowerCase())) { handle = await root.attribute(id, 'NativeWindowHandle'); break; }
        }
        if (!handle) throw new Error(`No open window title contains "${attach}"`);
        const hex = '0x' + Number(handle).toString(16);
        const { app: _app, ...rest } = caps;
        await this.wd.newSession({ ...rest, appTopLevelWindow: hex });
        this.log('info', `Attached to window "${attach}" (${hex})`);
      } finally {
        await root.deleteSession().catch(() => {});
      }
    } else {
      await this.wd.newSession(caps);
      this.log('info', `Launched ${appLabel(caps)} through the Windows driver`);
    }
    await this.wd.setImplicitWait(0);
  }

  // ------------------------------------------------------------------ locating

  /** Element ids matching one selector (parent scope and nth honoured). */
  private async find(sel: SelectorCandidate): Promise<string[]> {
    let scope: string | undefined;
    if (sel.parent) {
      const p = await this.find(sel.parent);
      if (p.length !== 1) return [];
      scope = p[0];
    }
    const { using, value } = toW3c(sel);
    const ids = await this.wd.findElements(using, value, scope);
    const nth = sel.options?.nth;
    return nth !== undefined ? (ids[nth] ? [ids[nth]] : []) : ids;
  }

  protected async looks(t: ElementTarget, primaryOnly: boolean): Promise<Array<Look<string>>> {
    return (primaryOnly ? t.selectors.slice(0, 1) : t.selectors).map((sel, idx) => ({
      sel, idx,
      find: async () => {
        try {
          const ids = await this.find(sel);
          return { count: ids.length, one: ids.length === 1 ? ids[0] : undefined, nth: (i: number) => ids[i] };
        } catch (e) {
          if (e instanceof WebDriverError && e.error === 'unreachable') throw e;
          return { count: 0, note: `error: ${(e as Error).message.split('\n')[0]}` };
        }
      },
    }));
  }

  protected async identity(t: ElementTarget, sel: SelectorCandidate, id: string) {
    const tag = await this.wd.tagName(id).catch(() => '');
    const name = await this.wd.attribute(id, 'Name').catch(() => undefined);
    return checkIdentity(t, sel, { tag: tag || t.tagName, role: tag ? roleOf(tag) : t.role, names: name ? [name] : [] });
  }

  /** Reason the element cannot be the target of this step type, from its control type. */
  protected override async unusable({ type: actionType }: Action, id: string): Promise<string | undefined> {
    if (!['fill', 'clear', 'check', 'uncheck', 'select'].includes(actionType)) return undefined;
    const tag = await this.wd.tagName(id).catch(() => '');
    if (!tag) return undefined;
    return incompatibility(actionType, { index: 0, tag, role: roleOf(tag), attributes: tag === 'Edit' || tag === 'Document' ? { type: 'text' } : {}, visible: true });
  }

  private appUrl() { return `app://${appLabel(desktopCapabilities(this.test.app!)).toLowerCase()}`; }

  /** AI healing over a snapshot of the UI Automation tree. */
  protected override async askAi(t: ElementTarget, a: Action, failure: string): Promise<AiPick<string>> {
    const root = parseUiaXml(await this.wd.source());
    const { elements, nodes } = snapshotUia(root);
    if (!elements.length) throw new HealRejected('AI healing: the window has no candidate elements');
    const title = await this.wd.title().catch(() => '');
    const url = this.appUrl();
    const response = await this.deps.ai!.heal({
      step: describeAction(a), actionType: a.type,
      recorded: { tagName: t.tagName, role: t.role, accessibleName: t.accessibleName, text: t.text, attributes: t.attributes, selectors: t.selectors.map(selectorLabel), url },
      failure, page: { url, title }, elements,
    });
    const element = elements.find((e) => e.index === response.elementIndex);
    if (!element) throw new HealRejected(`AI healing found no confident match: ${response.reasoning}`, response);
    if (response.confidence < MIN_HEAL_CONFIDENCE) throw new HealRejected(`AI healing rejected (confidence ${response.confidence.toFixed(2)} < ${MIN_HEAL_CONFIDENCE}): ${response.reasoning}`, response);
    const bad = incompatibility(a.type, element);
    if (bad) throw new HealRejected(`AI healing rejected: ${bad}`, response);
    const flags = riskFlags({ actionType: a.type, recorded: { tagName: t.tagName, role: t.role }, recordedUrl: url, pageUrl: url, pageTitle: title, elements, picked: element, reasoning: response.reasoning });

    // Build locators for the picked node and verify each against the live driver.
    const node = nodes.get(element.index)!;
    const verified: SelectorCandidate[] = [];
    let chosenId: string | undefined;
    for (const sel of rankDesktopSelectors(node, root)) {
      const ids = await this.find(sel).catch(() => []);
      const ok = ids.length === 1;
      if (ok && !chosenId) chosenId = ids[0];
      verified.push({ ...sel, verified: ok, notes: [...(sel.notes ?? []), 'AI-healed'] });
    }
    const selectors = [...verified.filter((s) => s.verified), ...verified.filter((s) => !s.verified)];
    const chosen = selectors.find((s) => s.verified);
    if (!chosen || !chosenId) throw new HealRejected('AI healing picked an element but no unique locator could be built for it', response);
    return { el: chosenId, chosen, selectors, response, riskFlags: flags };
  }

  // ------------------------------------------------------------------ actions

  /** Follow the window a step was recorded in (dialogs and secondary windows). */
  private async followWindow(a: Action) {
    const want = a.metadata.title;
    if (!want) return;
    const cur = await this.wd.title().catch(() => undefined);
    if (cur === undefined || cur === want) return;
    const handles = await this.wd.windowHandles().catch(() => []);
    if (handles.length < 2) return;
    for (const h of handles) {
      await this.wd.switchWindow(h).catch(() => {});
      if ((await this.wd.title().catch(() => '')) === want) return;
    }
  }

  protected async perform(a: Action, step: StepResult) {
    const timeout = a.timeoutMs ?? this.o.stepTimeoutMs;
    await this.followWindow(a);
    const E = (t: ElementTarget, field: Field = 'target') => this.locate(t, step, timeout, undefined, a, field);
    switch (a.type) {
      case 'click': await this.wd.click(await E(a.target)); break;
      case 'dblclick': await this.wd.pointer(await E(a.target), 'double'); break;
      case 'rightClick': await this.wd.pointer(await E(a.target), 'right'); break;
      case 'hover': await this.wd.pointer(await E(a.target), 'hover'); break;
      case 'fill': {
        const v = this.value(a.secretVariable ? this.secret(a.secretVariable) : a.value);
        const id = await E(a.target);
        await this.clearField(id);
        await this.wd.sendKeys(id, v);
        break;
      }
      case 'clear': await this.clearField(await E(a.target)); break;
      case 'press': {
        const keys = webdriverKeys(a.key);
        if (a.target) await this.wd.sendKeys(await E(a.target), keys);
        else await this.wd.keys(keys);
        break;
      }
      case 'select': {
        const id = await E(a.target);
        const label = this.value((a.labels ?? a.values)[0] ?? '');
        await this.wd.click(id);
        const items = await this.wd.findElements('name', label, id).catch(() => []);
        const pick = items[0] ?? (await this.wd.findElements('name', label))[0];
        if (!pick) throw new Error(`Option "${label}" not found in the list`);
        await this.wd.click(pick);
        break;
      }
      case 'check': case 'uncheck': {
        const id = await E(a.target);
        const want = a.type === 'check';
        if ((await this.toggleState(id)) !== want) await this.wd.click(id);
        if ((await this.toggleState(id)) !== want) throw new Error(`Could not ${a.type} the element`);
        break;
      }
      case 'dragTo': await this.wd.dragTo(await E(a.target), await E(a.destination, 'destination')); break;
      case 'wait':
        if (a.wait === 'timeout') await sleep(a.ms ?? 1000);
        else if (a.wait === 'elementVisible' && a.target) await this.poll(timeout, async () => [await this.wd.displayed(await E(a.target!)), 'element not visible']);
        else if (a.wait === 'elementHidden' && a.target) await this.poll(timeout, async () => [!(await this.visibleNow(a.target!)), 'element still visible']);
        // loadState / url waits have no meaning for a desktop window.
        break;
      case 'assert': await this.assert(a, step, timeout); break;
      case 'switchTab': {
        const handles = await this.wd.windowHandles();
        const want = a.metadata.title;
        if (!want) throw new Error('switch window: the step has no window title');
        for (const h of handles) { await this.wd.switchWindow(h); if ((await this.wd.title()) === want) return; }
        throw new Error(`No window titled "${want}"`);
      }
      case 'closeTab': await this.wd.closeWindow(); break;
      default:
        throw new UnsupportedStep(`"${a.type}" steps are not supported in Windows desktop tests`);
    }
  }

  private async clearField(id: string) {
    try { await this.wd.clear(id); } catch {
      // Rich edit controls without ValuePattern: select all and delete.
      await this.wd.sendKeys(id, webdriverKeys('Control+A') + webdriverKeys('Delete'));
    }
  }

  private async toggleState(id: string): Promise<boolean> {
    const s = await this.wd.attribute(id, 'Toggle.ToggleState').catch(() => null);
    if (s !== null) return s === '1' || /^on$/i.test(s);
    return this.wd.selected(id);
  }

  private async visibleNow(t: ElementTarget): Promise<boolean> {
    const ids = await this.find(t.selectors[0]).catch(() => []);
    if (!ids.length) return false;
    return this.wd.displayed(ids[0]).catch(() => false);
  }

  private async assert(a: Extract<Action, { type: 'assert' }>, step: StepResult, timeout: number) {
    const as = a.assertion;
    assertKnownCheck(as);
    const expected = as.expected === undefined ? '' : this.value(as.expected);
    const match = (actual: string, full: boolean) => as.regex ? safeRegExp(expected).test(actual) : full ? actual === expected : actual.includes(expected);
    const neg = (ok: boolean) => (as.negate ? !ok : ok);
    const say = (what: string, actual: string) => `expected ${as.negate ? 'not ' : ''}${what} "${expected}", got "${actual}"`;
    if (as.kind === 'url') throw new Error('URL assertions do not apply to desktop apps; assert the window title instead');
    if (as.kind === 'title') {
      await this.poll(timeout, async () => { const t = await this.wd.title(); return [neg(match(t, !as.regex)), say('window title', t)]; });
      return;
    }
    if (!a.target) throw new Error('Assertion has no target element');
    const t = a.target;
    if (as.kind === 'hidden' || (as.kind === 'visible' && as.negate)) {
      step.usedSelector = t.selectors[0];
      await this.poll(timeout, async () => [!(await this.visibleNow(t)), 'element is still visible']);
      return;
    }
    if (as.kind === 'count') {
      step.usedSelector = t.selectors[0];
      await this.poll(timeout, async () => { const n = (await this.find(t.selectors[0])).length; return [neg(n === Number(expected || 0)), say('count', String(n))]; });
      return;
    }
    const id = await this.locate(t, step, timeout, undefined, a);
    const text = async () => {
      const v = await this.wd.attribute(id, 'Value.Value').catch(() => null);
      const tx = await this.wd.text(id).catch(() => '');
      return { value: v ?? tx, text: tx || v || '' };
    };
    switch (as.kind) {
      case 'visible': await this.poll(timeout, async () => [await this.wd.displayed(id), 'element is not visible']); break;
      case 'enabled': await this.poll(timeout, async () => [neg(await this.wd.enabled(id)), `element is ${as.negate ? '' : 'not '}enabled`]); break;
      case 'disabled': await this.poll(timeout, async () => [neg(!(await this.wd.enabled(id))), `element is ${as.negate ? '' : 'not '}disabled`]); break;
      case 'checked': await this.poll(timeout, async () => [neg(await this.toggleState(id)), `element is ${as.negate ? '' : 'not '}checked`]); break;
      case 'containsText': await this.poll(timeout, async () => { const { text: x } = await text(); return [neg(match(x, false)), say('text containing', x)]; }); break;
      case 'hasText': await this.poll(timeout, async () => { const { text: x } = await text(); return [neg(match(x, true)), say('text', x)]; }); break;
      case 'value': await this.poll(timeout, async () => { const { value: x } = await text(); return [neg(match(x, true)), say('value', x)]; }); break;
      case 'attribute': await this.poll(timeout, async () => { const x = (await this.wd.attribute(id, as.attribute ?? '')) ?? ''; return [neg(match(x, true)), say(`attribute ${as.attribute}`, x)]; }); break;
    }
  }
}
