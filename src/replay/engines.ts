import type { EventEmitter } from 'node:events';
import type { Execution, ExecutionOptions, TestCase } from '../model/actions.js';
import { ReplayEngine, type ReplayDeps } from './ReplayEngine.js';
import { NativeReplayEngine } from '../mobile/NativeReplayEngine.js';
import { isNativeMobile } from '../mobile/appium.js';
import type { WebDriverClient } from '../mobile/webdriver.js';

/** What the studio server and the CI runner need from any engine (web, native mobile, desktop…). */
export interface Engine extends EventEmitter {
  readonly execution: Execution;
  run(): Promise<Execution>;
  stop(): void;
}

export interface EngineDeps extends ReplayDeps {
  /** Native app tests: WebDriver client factory (tests inject a fake server). */
  appDriver?: (serverUrl: string) => WebDriverClient;
  env?: NodeJS.ProcessEnv;
}

/**
 * Picks the engine for a test's platform: web tests (with or without mobile
 * device emulation) replay in Playwright; android / ios tests drive the app
 * through Appium. New platforms add a branch here.
 */
export function createEngine(test: TestCase, options: ExecutionOptions, deps: EngineDeps): Engine {
  if (isNativeMobile(test)) {
    if (deps.livePages) throw new Error('Steps of a native app test cannot be replayed inside a recording session; run the test instead');
    return new NativeReplayEngine(test, options, { artifactsDir: deps.artifactsDir, vault: deps.vault, driver: deps.appDriver, env: deps.env });
  }
  if (test.platform && test.platform !== 'web') throw new Error(`Tests for platform "${test.platform}" cannot run on this studio yet`);
  return new ReplayEngine(test, options, deps);
}
