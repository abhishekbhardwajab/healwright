import type { Locator, Page } from 'playwright';
import { expect } from '@playwright/test';
import { assertKnownCheck, type Assertion } from '../model/actions.js';

type Resolve = (s: string) => string;

/** Checks about the page as a whole. Returns false when the check needs an element. */
export async function checkPage(page: Page, as: Assertion, value: Resolve, timeout: number): Promise<boolean> {
  assertKnownCheck(as);
  if (as.kind !== 'url' && as.kind !== 'title') return false;
  const base = expect.configure({ timeout })(page);
  const m = as.negate ? base.not : base;
  const want = as.regex ? new RegExp(as.expected ?? '') : value(as.expected ?? '');
  await (as.kind === 'url' ? m.toHaveURL(want) : m.toHaveTitle(want));
  return true;
}

/** One check on one element. Throws when it does not hold within the timeout. */
export async function checkElement(loc: Locator, as: Assertion, value: Resolve, timeout: number): Promise<void> {
  assertKnownCheck(as);
  const want = () => (as.regex ? new RegExp(as.expected ?? '') : value(as.expected ?? ''));
  const base = expect.configure({ timeout })(loc);
  const m = as.negate ? base.not : base;
  switch (as.kind) {
    case 'visible': await m.toBeVisible(); break;
    case 'hidden': await m.toBeHidden(); break;
    case 'enabled': await m.toBeEnabled(); break;
    case 'disabled': await m.toBeDisabled(); break;
    case 'checked': await m.toBeChecked(); break;
    case 'containsText': await m.toContainText(want()); break;
    case 'hasText': await m.toHaveText(want()); break;
    case 'value': await m.toHaveValue(want()); break;
    case 'attribute': await m.toHaveAttribute(as.attribute ?? '', want()); break;
    case 'count': await m.toHaveCount(Number(as.expected ?? 0)); break;
  }
}
