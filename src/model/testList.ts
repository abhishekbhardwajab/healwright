import type { TestCase } from './actions.js';

/** A test as lists and menus need it: without its steps and data, which make up nearly all of its size. */
export interface TestListItem extends Omit<TestCase, 'actions' | 'variables' | 'dataRows'> {
  stepCount: number;
  hasChecks: boolean;
  /** Some step has its own exception rules. */
  hasStepRules: boolean;
}

export function testListItem(t: TestCase): TestListItem {
  const { actions, variables: _v, dataRows: _d, ...rest } = t;
  return { ...rest, stepCount: actions.length, hasChecks: actions.some((a) => a.type === 'assert'), hasStepRules: actions.some((a) => !!a.onError?.length) };
}
