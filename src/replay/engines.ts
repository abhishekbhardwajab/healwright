import type { EventEmitter } from 'node:events';
import type { Execution, ExecutionOptions, TestCase } from '../model/actions.js';
import { ReplayEngine, type ReplayDeps } from './ReplayEngine.js';
import { DesktopReplayEngine, type DesktopDeps } from '../desktop/DesktopReplayEngine.js';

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
}

export function createEngine(test: TestCase, options: ExecutionOptions, deps: EngineDeps): Engine {
  switch (test.platform ?? 'web') {
    case 'web': return new ReplayEngine(test, options, deps);
    case 'windows':
      if (deps.livePages) throw new Error('A Windows desktop test cannot replay inside a browser recording session');
      return new DesktopReplayEngine(test, options, { artifactsDir: deps.artifactsDir, vault: deps.vault, ai: deps.ai, ...deps.desktop });
    default: throw new Error(`Tests for platform "${test.platform}" are not supported by this build`);
  }
}
