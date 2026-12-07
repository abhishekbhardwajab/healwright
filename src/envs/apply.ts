import type { TestCase } from '../model/actions.js';
import { withBaseUrl } from './baseUrl.js';
import type { ResolvedEnvironment } from './types.js';

/**
 * The test as it runs in an environment: recorded origin swapped for the
 * environment's base URL, and the environment's variables layered over the
 * test's own. The saved test is never changed, so heals found in staging are
 * written back against the URLs it was recorded on.
 *
 * Variable precedence (lowest first): test, environment, run (--var / run settings).
 */
export function applyEnvironment(test: TestCase, env: ResolvedEnvironment | undefined, runVariables: Record<string, string> = {}): { test: TestCase; variables: Record<string, string> } {
  if (!env) return { test, variables: runVariables };
  const moved = env.baseUrl ? withBaseUrl(test, env.baseUrl) : test;
  return { test: moved, variables: { ...env.variables, ...runVariables } };
}

/** Secret names a test needs that the environment (or the process env) does not provide. */
export function missingSecrets(test: TestCase, env: ResolvedEnvironment | undefined, processEnv: NodeJS.ProcessEnv = {}): string[] {
  const need = new Set<string>();
  for (const a of test.actions) if (a.type === 'fill' && a.secretVariable && !a.disabled) need.add(a.secretVariable);
  return [...need].filter((n) => env?.secrets[n] === undefined && processEnv[n] === undefined).sort();
}
