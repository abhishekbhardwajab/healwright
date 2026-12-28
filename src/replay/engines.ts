import type { EventEmitter } from 'node:events';
import type { Execution, ExecutionOptions, TestCase } from '../model/actions.js';
import { ReplayEngine, type ReplayDeps } from './ReplayEngine.js';
import { DesktopReplayEngine, type DesktopDeps } from '../desktop/DesktopReplayEngine.js';
import { NativeReplayEngine } from '../mobile/NativeReplayEngine.js';
import { isNativeMobile } from '../mobile/appium.js';
import type { WebDriverClient } from '../webdriver/client.js';
import { WebDriverReplayEngine } from './WebDriverReplayEngine.js';
import { allowedWebDriverUrls } from './webdriverTarget.js';

/**
 * The replay seam: every engine reports the same Execution shape (steps,
 * logs, heal proposals), so the studio, CI runner, reports, run history and
 * alerts do not care which driver ran a test. Pick one by test.platform.
 */
export interface Engine extends EventEmitter {
  readonly execution: Execution;
  run(): Promise<Execution>;
  stop(): void;
}

export interface EngineDeps extends ReplayDeps {
  /** Windows desktop settings (see DesktopDeps). */
  desktop?: Omit<DesktopDeps, 'artifactsDir' | 'vault' | 'ai'>;
  /** Native app tests: WebDriver client factory (tests inject a fake server). */
  appDriver?: (serverUrl: string) => WebDriverClient;
  /**
   * WebDriver servers web tests may replay on with `engine: 'webdriver'`
   * (with credentials). Default: WEBDRIVER_URL / WEBDRIVER_ALLOWED_URLS.
   */
  webdriverUrls?: string[];
  /** Web tests on WebDriver: client factory (tests inject one). */
  webDriver?: (serverUrl: string) => WebDriverClient;
  env?: NodeJS.ProcessEnv;
}

/**
 * Picks the engine for a test's platform: web tests (with or without mobile
 * device emulation) replay in Playwright, or over W3C WebDriver on a grid
 * with `engine: 'webdriver'`; android / ios tests drive the app
 * through Appium; windows tests drive the app through WinAppDriver.
 */
export function createEngine(test: TestCase, options: ExecutionOptions, deps: EngineDeps): Engine {
  if (isNativeMobile(test)) {
    if (deps.livePages) throw new Error('Steps of a native app test cannot be replayed inside a recording session; run the test instead');
    return new NativeReplayEngine(test, options, { artifactsDir: deps.artifactsDir, vault: deps.vault, driver: deps.appDriver, env: deps.env, exceptions: deps.exceptions });
  }
  switch (test.platform ?? 'web') {
    case 'web':
      if (options.engine === 'webdriver') {
        if (deps.livePages) throw new Error('A recording session replays in its own browser; run the test to use a WebDriver server');
        return new WebDriverReplayEngine(test, options, {
          artifactsDir: deps.artifactsDir, vault: deps.vault, fileRoots: deps.fileRoots, env: deps.env, driver: deps.webDriver,
          webdriverUrls: deps.webdriverUrls ?? allowedWebDriverUrls(deps.env), exceptions: deps.exceptions, mcp: deps.mcp,
        });
      }
      return new ReplayEngine(test, options, deps);
    case 'windows':
      if (deps.livePages) throw new Error('A Windows desktop test cannot replay inside a browser recording session');
      return new DesktopReplayEngine(test, options, { artifactsDir: deps.artifactsDir, vault: deps.vault, ai: deps.ai, env: deps.env, exceptions: deps.exceptions, ...deps.desktop });
    default: throw new Error(`Tests for platform "${test.platform}" are not supported by this build`);
  }
}
