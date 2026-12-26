import type { ElementTarget } from '../../model/actions.js';

/**
 * Exporting many tests as one code project (BDD: feature files, step
 * definitions, locators, helpers). See docs/CODE_PROJECTS.md.
 *
 * plan.ts turns the tests into a ProjectPlan, which knows nothing about a
 * programming language. A language printer (java.ts, typescript.ts, python.ts)
 * writes step definitions and locators from it, and the helper files come from
 * templates/. The plan is the same for every framework, so changing Selenium
 * for Playwright changes locators and helpers, never the feature files or the
 * step definitions (unless a framework cannot do something, which is reported).
 */
export const PROJECT_LANGUAGES = ['java', 'typescript', 'python'] as const;
export type ProjectLanguage = typeof PROJECT_LANGUAGES[number];
export const PROJECT_FRAMEWORKS = ['selenium', 'playwright', 'appium'] as const;
export type ProjectFramework = typeof PROJECT_FRAMEWORKS[number];
/** split: a feature per test, a locators and steps file per page. single: one file of each. */
export const PROJECT_LAYOUTS = ['split', 'single'] as const;
export type ProjectLayout = typeof PROJECT_LAYOUTS[number];

/** A value handed to a helper function. */
export type Arg =
  | { el: number }
  /** A quoted text parameter of the sentence: data.text(name). */
  | { param: string }
  /** A number parameter of the sentence. */
  | { num: string }
  /** The name of a secret, from a parameter or written in the code: data.secret(…). */
  | { secret: { param: string } | { raw: string } }
  /** Text written in the code; ${names} in it are filled in when it runs. */
  | { text: string }
  /** Text written in the code as is. */
  | { raw: string }
  /** A number written in the code. */
  | { int: number }
  | { bool: boolean }
  /** A list of texts (each may hold ${names}). */
  | { list: string[] };

/** One call on a helper: ui.click(…), data.set(…), api.send(…). `body` = calls that run inside it. */
export interface Op { on: 'ui' | 'data' | 'api'; fn: string; args: Arg[]; body?: Op[] }

/** A piece of a step sentence: plain words, an element's name, or a parameter. */
export type Part = string | { el: number } | { text: string } | { int: string };

export type StepKind = 'given' | 'when' | 'then';

export interface StepDef {
  id: number;
  kind: StepKind;
  parts: Part[];
  ops: Op[];
  /** Index into ProjectPlan.stepFiles. */
  file: string;
  /** The sentence takes the scenario's data table (only the test data step). */
  table?: boolean;
}

export interface ProjectElement {
  id: number;
  target: ElementTarget;
  platform: 'web' | 'android' | 'ios';
  /** Readable name used in sentences: the "Log in" button. */
  phrase: string;
  /** Words for the identifier: ["log", "in", "button"]. */
  words: string[];
  page: string;
}

export interface ScenarioStep { keyword: 'Given' | 'When' | 'Then' | 'And'; text: string; def: number; table?: string[][]; comments?: string[] }

export interface Scenario {
  testId: string;
  name: string;
  tags: string[];
  comments: string[];
  steps: ScenarioStep[];
  examples?: { columns: string[]; rows: string[][] };
}

export interface FeatureFile { file: string; name: string; scenarios: Scenario[] }

export interface PageFile { name: string; elements: ProjectElement[] }

export interface ProjectWarning { test?: string; message: string; /** The exported test checks less than the recorded one. */ gap?: boolean }

export interface ProjectPlan {
  features: FeatureFile[];
  pages: PageFile[];
  elements: ProjectElement[];
  steps: StepDef[];
  /** Step files in order: "Common", then one per page (or a single "Steps"). */
  stepFiles: string[];
  warnings: ProjectWarning[];
  baseUrl?: string;
  secrets: string[];
  /** Upload files the tests attach: name in test-files/ and where healwright keeps it. */
  uploads: Array<{ name: string; source?: string }>;
  /** Appium capabilities by app name. */
  apps: Array<{ name: string; capabilities: Record<string, unknown> }>;
  uses: { api: boolean };
  stats: { tests: number; scenarios: number; steps: number; stepDefinitions: number; elements: number; elementUses: number };
}
