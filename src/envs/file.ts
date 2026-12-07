import { existsSync, readFileSync } from 'node:fs';
import { checkBaseUrl, checkEnvName, checkVariables, EnvironmentError, type ResolvedEnvironment } from './types.js';

/**
 * healwright.environments.json: environment profiles for CI, committed next to
 * the tests. Secret values never go in the file; each secret names the CI
 * variable that holds it:
 *
 *   { "environments": [
 *       { "name": "staging", "baseUrl": "https://staging.example.com",
 *         "variables": { "plan": "trial" },
 *         "secrets": { "PASSWORD": "STAGING_PASSWORD" } } ] }
 *
 * The studio's Environments page exports this file.
 */
export interface EnvFileEntry {
  name: string;
  baseUrl?: string;
  default?: boolean;
  protected?: boolean;
  variables?: Record<string, string>;
  /** Test secret name -> CI environment variable name. */
  secrets?: Record<string, string>;
}

export const DEFAULT_ENV_FILE = 'healwright.environments.json';

export function readEnvFile(file: string): EnvFileEntry[] {
  if (!existsSync(file)) throw new EnvironmentError(`Environment file not found: ${file}`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new EnvironmentError(`${file} is not valid JSON: ${(e as Error).message}`); }
  const list = Array.isArray(raw) ? raw : (raw as { environments?: unknown })?.environments;
  if (!Array.isArray(list)) throw new EnvironmentError(`${file} needs an "environments" list`);
  return list.map((e, i) => {
    if (!e || typeof e !== 'object') throw new EnvironmentError(`${file}: environment #${i + 1} is not an object`);
    const x = e as Record<string, unknown>;
    return {
      name: checkEnvName(x.name),
      baseUrl: checkBaseUrl(x.baseUrl),
      default: x.default === true || undefined,
      protected: x.protected === true || undefined,
      variables: checkVariables(x.variables, 'variables'),
      secrets: checkVariables(x.secrets, 'secrets'),
    };
  });
}

/**
 * Picks one profile (by name, else the default) and reads its secrets from the
 * process environment. Missing secret variables are returned, not thrown: steps
 * that need them fail with a clear message.
 */
export function pickEnvironment(entries: EnvFileEntry[], name: string | undefined, processEnv: NodeJS.ProcessEnv): { env?: ResolvedEnvironment; missing: string[] } {
  const e = name ? entries.find((x) => x.name.toLowerCase() === name.toLowerCase()) : entries.find((x) => x.default);
  if (name && !e) throw new EnvironmentError(`No environment "${name}". Known: ${entries.map((x) => x.name).join(', ') || '(none)'}`);
  if (!e) return { missing: [] };
  const secrets: Record<string, string> = {};
  const missing: string[] = [];
  for (const [secret, variable] of Object.entries(e.secrets ?? {})) {
    const v = processEnv[variable];
    if (v === undefined || v === '') missing.push(variable); else secrets[secret] = v;
  }
  return { env: { id: `file:${e.name}`, name: e.name, baseUrl: e.baseUrl, variables: e.variables ?? {}, secrets, protected: e.protected }, missing };
}
