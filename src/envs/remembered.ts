import { seal, unseal, type KeyProvider, type Sealed } from '../store/crypto.js';
import type { SecretVault } from '../recorder/secrets.js';
import type { TestCase } from '../model/actions.js';

/**
 * Passwords typed while recording, kept for one test because the person asked
 * for it. Without this they live in memory only, so a sign-in test stops
 * working when the studio restarts.
 *
 * Sealed with the tenant's key together with the test and workspace ids (a
 * blob copied to another test will not open), and each value only works on the
 * site it was typed on (SecretVault.valueFor).
 */
export interface RememberedSecrets {
  testId: string;
  workspaceId: string;
  /** Variable names, e.g. LOGIN_PASSWORD. Never the values. */
  names: string[];
  /** Sites the values may be typed on. */
  origins: string[];
  sealed: Sealed;
  savedAt: number;
  savedBy: string;
}

type Values = Record<string, { value: string; origins: string[] }>;

/** Names of the secret values a test types into fields. */
export function secretsTyped(test: Pick<TestCase, 'actions'>): string[] {
  return [...new Set(test.actions.flatMap((a) => (a.type === 'fill' && a.secretVariable ? [a.secretVariable] : [])))];
}

/** Seals what the recording typed for this test; undefined when there is nothing to keep. */
export function rememberSecrets(keys: KeyProvider, tenant: string, test: TestCase, vault: SecretVault, by: string): RememberedSecrets | undefined {
  const values: Values = {};
  for (const name of secretsTyped(test)) {
    const value = vault.get(name);
    const origin = vault.originOf(name);
    if (value && origin) values[name] = { value, origins: [origin] };
  }
  const names = Object.keys(values);
  if (!names.length) return undefined;
  return {
    testId: test.id, workspaceId: test.projectId, names, origins: [...new Set(Object.values(values).flatMap((v) => v.origins))],
    sealed: seal(JSON.stringify({ v: 1, testId: test.id, workspaceId: test.projectId, values }), keys, tenant), savedAt: Date.now(), savedBy: by,
  };
}

/** The values, or none when the blob does not belong to this test or cannot be opened (key changed). */
export function openRemembered(keys: KeyProvider, tenant: string, r: RememberedSecrets | undefined, test: Pick<TestCase, 'id' | 'projectId'>): Values {
  if (!r) return {};
  try {
    const o = JSON.parse(unseal(r.sealed, keys, tenant)) as { testId: string; workspaceId: string; values: Values };
    return o.testId === test.id && o.workspaceId === test.projectId ? o.values : {};
  } catch { return {}; }
}
