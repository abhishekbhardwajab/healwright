import { seal, unseal, type KeyProvider, type Sealed } from '../store/crypto.js';
import type { Integration } from './types.js';

/**
 * Integration secrets are sealed on their own, with the tenant's data key,
 * even when database encryption is turned off. The integration and workspace
 * ids are sealed with them and checked on open, so a blob copied onto another
 * integration (or another workspace) will not open.
 */
export function sealSecrets(keys: KeyProvider, tenant: string, i: Pick<Integration, 'id' | 'workspaceId'>, secrets: Record<string, string>): Sealed | undefined {
  const clean = Object.fromEntries(Object.entries(secrets).filter(([, v]) => typeof v === 'string' && v !== ''));
  if (!Object.keys(clean).length) return undefined;
  return seal(JSON.stringify({ v: 1, integrationId: i.id, workspaceId: i.workspaceId, secrets: clean }), keys, tenant);
}

export function openSecrets(keys: KeyProvider, tenant: string, i: Pick<Integration, 'id' | 'workspaceId' | 'secrets'>): Record<string, string> {
  if (!i.secrets) return {};
  const o = JSON.parse(unseal(i.secrets, keys, tenant)) as { integrationId: string; workspaceId: string; secrets: Record<string, string> };
  if (o.integrationId !== i.id || o.workspaceId !== i.workspaceId) throw new Error('Integration secrets do not belong to this integration');
  return o.secrets;
}

/** What the UI may show for a saved secret: the host for URLs, else the last 4 characters. */
export function secretHint(value: string): string {
  try {
    const u = new URL(value);
    if (u.protocol === 'http:' || u.protocol === 'https:') return `${u.host}/…${value.slice(-4)}`;
  } catch { /* not a URL */ }
  return value.length > 12 ? `••••${value.slice(-4)}` : '••••';
}
