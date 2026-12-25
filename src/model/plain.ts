import { describeAction, type Action, type Assertion, type ElementTarget, type Execution, type StepResult } from './actions.js';
import type { Triage } from '../triage/types.js';

/**
 * Steps, checks and failures in everyday words, for people who are not
 * testers: no locators, no role names, no milliseconds. The simple view uses
 * it; reports for engineers keep describeAction and the raw error.
 *
 * No Node imports: the web app shares this file.
 */

const quote = (s: string) => `“${s}”`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** What kind of thing it is, as someone would say it. */
const THING: Record<string, string> = {
  button: 'button', link: 'link', textbox: 'box', searchbox: 'search box', combobox: 'list', listbox: 'list', checkbox: 'tick box', radio: 'option', switch: 'switch', tab: 'tab',
  heading: 'heading', img: 'picture', image: 'picture', menuitem: 'menu item', option: 'option', slider: 'slider', spinbutton: 'number box', dialog: 'pop-up', alert: 'message', status: 'message',
  a: 'link', input: 'box', textarea: 'box', select: 'list', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', p: 'text', label: 'label', table: 'table', form: 'form',
};

const nameOf = (t: ElementTarget) => oneLine(t.accessibleName || t.attributes?.placeholder || t.text || '');

/** "the “Log in” button", "the “Email” box", "the page's text". */
export function plainTarget(t: ElementTarget): string {
  const thing = THING[(t.role || '').toLowerCase()] ?? THING[t.tagName.toLowerCase()];
  const name = clip(nameOf(t), 60);
  if (name) return thing ? `the ${quote(name)} ${thing}` : quote(name);
  return thing ? `a ${thing}` : 'something on the page';
}

/** "example.com" or "example.com/contact". */
export function plainUrl(u: string): string {
  try {
    const x = new URL(u);
    const path = x.pathname === '/' ? '' : x.pathname.replace(/\/$/, '');
    return clip(x.host.replace(/^www\./, '') + path, 60);
  } catch { return clip(u, 60); }
}

const KEYS: Record<string, string> = { Enter: 'Enter', Escape: 'Esc', ArrowDown: 'the down arrow', ArrowUp: 'the up arrow', ArrowLeft: 'the left arrow', ArrowRight: 'the right arrow', Backspace: 'Backspace', ' ': 'the space bar' };

/** One step, as you would tell someone on the phone. */
export function plainAction(a: Action): string {
  if (a.name) return a.name;
  const t = a.target ? plainTarget(a.target) : '';
  switch (a.type) {
    case 'navigate': return `Open ${plainUrl(a.url)}`;
    case 'goBack': return 'Go back a page';
    case 'goForward': return 'Go forward a page';
    case 'reload': return 'Reload the page';
    case 'click': case 'tap': return `Click ${t}`;
    case 'dblclick': return `Double-click ${t}`;
    case 'rightClick': return `Right-click ${t}`;
    case 'hover': return `Point at ${t}`;
    case 'fill': return a.secretVariable ? `Type the password or code into ${t}` : a.value ? `Type ${quote(clip(oneLine(a.value), 60))} into ${t}` : `Empty ${t}`;
    case 'clear': return `Empty ${t}`;
    case 'press': return `Press ${KEYS[a.key] ?? a.key}`;
    case 'select': return `Choose ${quote(clip((a.labels ?? a.values).join(', '), 60))} in ${t}`;
    case 'check': return `Tick ${t}`;
    case 'uncheck': return `Untick ${t}`;
    case 'setInputFiles': return `Attach ${a.files.map((f) => quote(f)).join(', ')}`;
    case 'scroll': return a.target ? `Scroll ${t}` : a.y > 0 ? 'Scroll down the page' : 'Scroll to the top';
    case 'dragTo': return `Drag ${t} to ${plainTarget(a.destination)}`;
    case 'swipe': return `Swipe ${a.direction}`;
    case 'wait': return a.wait === 'timeout' ? `Wait ${plainSeconds(a.ms ?? 1000)}` : 'Wait until the page is ready';
    case 'assert': return plainCheck(a.assertion, a.target);
    case 'switchTab': return 'Go to the other tab';
    case 'closeTab': return 'Close the tab';
    case 'useFlow': return `Do ${quote(a.flowName)}`;
    case 'snapshot': return a.target ? `See that ${t} looks the same as before` : 'See that the page looks the same as before';
    default: return describeAction(a);
  }
}

/** A check as a sentence that is either true or false: "The page shows “Thank you”". */
export function plainCheck(c: Assertion, target?: ElementTarget): string {
  const what = target ? plainTarget(target) : 'the page';
  const it = what.charAt(0).toUpperCase() + what.slice(1);
  const exp = quote(clip(oneLine(c.expected ?? ''), 80));
  const no = !!c.negate;
  switch (c.kind) {
    case 'visible': return `${it} is ${no ? 'not ' : ''}there`;
    case 'hidden': return `${it} is ${no ? '' : 'not '}there`;
    case 'containsText': case 'hasText': return `The page ${no ? 'does not show' : 'shows'} ${exp}`;
    case 'url': return `The address ${no ? 'is not' : 'is'} ${quote(plainUrl(c.expected ?? ''))}`;
    case 'title': return `The page title ${no ? 'is not' : 'is'} ${exp}`;
    case 'enabled': return `${it} can ${no ? 'not ' : ''}be used`;
    case 'disabled': return `${it} can ${no ? '' : 'not '}be used`;
    case 'checked': return `${it} is ${no ? 'not ' : ''}ticked`;
    case 'value': return `${it} ${no ? 'does not contain' : 'contains'} ${exp}`;
    case 'count': return `There ${no ? 'are not' : 'are'} ${c.expected ?? 'some'} of ${what}`;
    default: return `${it} is ${no ? 'not ' : ''}as expected`;
  }
}

export function plainSeconds(ms: number): string {
  if (ms < 950) return 'less than a second';
  if (ms < 90_000) { const s = ms < 10_000 ? Math.round(ms / 100) / 10 : Math.round(ms / 1000); return `${s} second${s === 1 ? '' : 's'}`; }
  const m = Math.round(ms / 60_000);
  return `${m} minute${m === 1 ? '' : 's'}`;
}

export interface PlainFailure {
  /** One sentence: what went wrong. */
  what: string;
  /** What we saw instead, when we know. */
  saw?: string;
  /** What to do about it. */
  next: string;
  /** site: the website most likely has a problem. check: the check itself needs attention. unknown: could be either. */
  blame: 'site' | 'check' | 'unknown';
  /** 0-based step it stopped at. */
  step?: number;
}

const stripQuotes = (s: string) => s.trim().replace(/^["“']|["”']$/g, '');

/**
 * Why a check did not pass, in words anyone can act on. Built from the same
 * evidence as triage; when the evidence does not say whose fault it is, this
 * says so instead of guessing.
 */
export function plainFailure(e: Pick<Execution, 'status' | 'steps' | 'logs'>, actions: Action[], triage?: Triage): PlainFailure {
  const s: StepResult | undefined = e.steps.find((x) => x.status === 'failed' && !x.continued);
  if (!s) {
    if (e.status === 'stopped') return { what: 'The check was stopped before it finished.', next: 'Press Check now to start it again.', blame: 'unknown' };
    return { what: 'The check could not run.', next: 'Try again in a moment. If it keeps happening, tell whoever set up healwright.', blame: 'unknown' };
  }
  const a = actions[s.index];
  const err = s.error ?? '';
  const step = s.index;
  const out = (what: string, next: string, blame: PlainFailure['blame'], saw?: string): PlainFailure => ({ what, next, blame, step, ...(saw ? { saw } : {}) });

  if (/Secret \S+ is not available/.test(err)) {
    return out('This check needs a password it does not have.', 'Open the check, choose “Record it again”, type the password and let healwright remember it.', 'check');
  }
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND/.test(err)) return out('There is no website at this address right now.', 'Check the address for typing mistakes. If it is right, the domain name may have expired or the site may have moved.', 'site');
  if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/.test(err)) return out('The computer running healwright is not connected to the internet.', 'Check the connection, then press Check now.', 'unknown');
  if (/ERR_CERT|SSL/.test(err)) return out('Browsers show a security warning instead of this website.', 'The site’s security certificate has a problem, often because it expired. Ask whoever hosts the site to renew it.', 'site');
  if (/net::ERR_|ECONNREFUSED/.test(err)) return out('The website did not answer.', 'It may be down. Try opening it yourself; if it does not load for you either, tell whoever hosts it.', 'site');

  const server = triage && /http5\d\d/.test(triage.signature);
  if (server) return out(`The website had an error of its own while we tried to: ${lower(a ? plainAction(a) : 'use it')}.`, 'This is a problem on the website, not with your check. Send the message below to whoever looks after the site.', 'site');

  if (a?.type === 'assert') {
    const got = /Received(?: string)?: (.+)/.exec(err)?.[1];
    const seen = got && !/^<element/.test(got) ? clip(stripQuotes(got), 120) : undefined;
    // The same sentence turned round: "The page does not show “Thank you”".
    return out(`${plainCheck({ ...a.assertion, negate: !a.assertion.negate }, a.target)}.`, 'Look at the picture. If the page is right and only the wording changed, record the check again. If the page is wrong, tell whoever looks after the site.', 'unknown', seen === '' ? 'nothing there' : seen ? quote(seen) : undefined);
  }
  if (a?.type === 'snapshot') return out('The page looks different from last time.', 'Look at the picture. If the change was meant to happen, record the check again.', 'unknown');
  if (triage?.category === 'environment' && /40[13]/.test(triage.signature)) return out('The website did not let us in.', 'The password may have changed, or the account may be locked. Try signing in yourself.', 'unknown');
  if (/Element not found|No recorded locator matches/.test(err)) {
    const what = a?.target ? plainTarget(a.target) : 'what this step uses';
    return out(`We could not find ${what} on the page.`, 'Look at the picture. If it moved or has a new name, record the check again. If it should be there, tell whoever looks after the site.', 'unknown');
  }
  if (/Timeout|timed out/i.test(err)) return out(`The website was too slow, or did not react, when we tried to: ${lower(a ? plainAction(a) : 'use it')}.`, 'Press Check now to see if it happens again. If it does, tell whoever looks after the site.', 'unknown');
  return out(`We got stuck when we tried to: ${lower(a ? plainAction(a) : 'use the site')}.`, 'Look at the picture to see what was on the screen.', 'unknown');
}

const lower = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** A message to paste into an email or chat for whoever looks after the website. */
export function messageForFixer(o: { name: string; url?: string; at: number; actions: Action[]; failure: PlainFailure; error?: string; locale?: string }): string {
  const upTo = o.failure.step ?? o.actions.length - 1;
  const lines = [
    `Hi, something is not working on ${o.url ? plainUrl(o.url) : 'our website'}.`,
    '',
    o.failure.what,
    ...(o.failure.saw ? [`Instead we saw: ${o.failure.saw}`] : []),
    '',
    'To see it yourself:',
    ...o.actions.slice(0, upTo + 1).filter((a) => !a.disabled).map((a, i) => `${i + 1}. ${plainAction(a)}`),
    '',
    `Checked ${new Date(o.at).toLocaleString(o.locale)} with healwright (“${o.name}”).`,
  ];
  const tech = oneLine((o.error ?? '').split('\n')[0]);
  if (tech) lines.push('', `Technical detail: ${clip(tech, 300)}`);
  return lines.join('\n');
}
