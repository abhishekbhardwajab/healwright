import { seal, unseal, type KeyProvider, type Sealed } from '../store/crypto.js';
import type { Environment, ResolvedEnvironment } from './types.js';

/**
 * Environment secrets are sealed on their own with the tenant's data key (even
 * when database encryption is off). The environment and workspace ids are sealed
 * with them and checked on open, so a blob copied to another environment or
 * workspace will not open.
 */
export function sealEnvSecrets(keys: KeyProvider, tenant: string, e: Pick<Environment, 'id' | 'workspaceId'>, secrets: Record<string, string>): Sealed | undefined {
  const clean = Object.fromEntries(Object.entries(secrets).filter(([, v]) => typeof v === 'string' && v !== ''));
  if (!Object.keys(clean).length) return undefined;
  return seal(JSON.stringify({ v: 1, environmentId: e.id, workspaceId: e.workspaceId, secrets: clean }), keys, tenant);
}

export function openEnvSecrets(keys: KeyProvider, tenant: string, e: Pick<Environment, 'id' | 'workspaceId' | 'secrets'>): Record<string, string> {
  if (!e.secrets) return {};
  const o = JSON.parse(unseal(e.secrets, keys, tenant)) as { environmentId: string; workspaceId: string; secrets: Record<string, string> };
  if (o.environmentId !== e.id || o.workspaceId !== e.workspaceId) throw new Error('Environment secrets do not belong to this environment');
  return o.secrets;
}

export function resolveEnvironment(keys: KeyProvider, tenant: string, e: Environment): ResolvedEnvironment {
  let secrets: Record<string, string> = {};
  try { secrets = openEnvSecrets(keys, tenant, e); } catch { throw new Error(`The secrets of environment "${e.name}" cannot be opened (the data key changed?). An owner can set them again.`); }
  return { id: e.id, name: e.name, baseUrl: e.baseUrl, variables: { ...e.variables }, secrets, protected: e.protected };
}
