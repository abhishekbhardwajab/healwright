import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Encryption at rest for the studio's stored data.
 *
 * Data is sealed with AES-256-GCM. Keys come from a KeyProvider, looked up by a
 * *scope*. A local install has one scope ("default"); a multi-tenant deployment
 * passes the tenant id as the scope and plugs in a provider backed by a KMS /
 * secrets manager, so every tenant gets its own data key without changing the
 * store. The scope and key id are bound into the ciphertext as additional
 * authenticated data, so one tenant's blob cannot be decrypted as another's.
 */
export interface KeyProvider {
  /** Key for new writes in this scope. */
  activeKey(scope: string): DataKey;
  /** Key by id, so data written before a key rotation can still be read. */
  keyById(scope: string, id: string): DataKey | undefined;
}

export interface DataKey { id: string; key: Buffer }

export interface Sealed {
  healwright: 'enc-v1';
  alg: 'A256GCM';
  scope: string;
  kid: string;
  iv: string;
  tag: string;
  data: string;
}

export const keyId = (key: Buffer) => createHash('sha256').update(key).digest('hex').slice(0, 12);
const aad = (scope: string, kid: string) => Buffer.from(`healwright:${scope}:${kid}`);

export function seal(plaintext: string, keys: KeyProvider, scope: string): Sealed {
  const k = keys.activeKey(scope);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k.key, iv);
  c.setAAD(aad(scope, k.id));
  const data = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return { healwright: 'enc-v1', alg: 'A256GCM', scope, kid: k.id, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function isSealed(v: unknown): v is Sealed {
  return !!v && typeof v === 'object' && (v as Sealed).healwright === 'enc-v1';
}

export function unseal(s: Sealed, keys: KeyProvider, scope: string): string {
  if (s.scope !== scope) throw new Error(`Encrypted data belongs to scope "${s.scope}", not "${scope}"`);
  const k = keys.keyById(scope, s.kid);
  if (!k) throw new Error(`No data key "${s.kid}" is available to decrypt the store. Set DATA_KEY to the key it was written with.`);
  const d = createDecipheriv('aes-256-gcm', k.key, Buffer.from(s.iv, 'base64'));
  d.setAAD(aad(scope, s.kid));
  d.setAuthTag(Buffer.from(s.tag, 'base64'));
  try {
    return Buffer.concat([d.update(Buffer.from(s.data, 'base64')), d.final()]).toString('utf8');
  } catch {
    throw new Error('Stored data could not be decrypted: wrong DATA_KEY or the file was tampered with');
  }
}

/**
 * One record of a database, sealed with a given key: IV (12 bytes), tag (16),
 * ciphertext. `place` says where the record belongs (scope, collection, key),
 * so a sealed record cannot be passed off as another one.
 */
export function sealRecord(plaintext: string, k: DataKey, place: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k.key, iv);
  c.setAAD(Buffer.from(`healwright:record:${k.id}:${place}`));
  const body = c.update(plaintext, 'utf8'), rest = c.final();
  return Buffer.concat([iv, c.getAuthTag(), body, rest]);
}

export function openRecord(sealed: Uint8Array, k: DataKey, place: string): string {
  const d = createDecipheriv('aes-256-gcm', k.key, sealed.subarray(0, 12));
  d.setAAD(Buffer.from(`healwright:record:${k.id}:${place}`));
  d.setAuthTag(sealed.subarray(12, 28));
  try {
    return Buffer.concat([d.update(sealed.subarray(28)), d.final()]).toString('utf8');
  } catch {
    throw new Error('Stored data could not be decrypted: the file was damaged or tampered with');
  }
}

/** Accepts a 32-byte key as base64 or hex; anything else is treated as a passphrase and stretched with scrypt. */
export function parseKey(material: string): Buffer {
  const m = material.trim();
  if (/^[0-9a-f]{64}$/i.test(m)) return Buffer.from(m, 'hex');
  const b = Buffer.from(m, 'base64');
  if (b.length === 32 && b.toString('base64').replace(/=+$/, '') === m.replace(/=+$/, '')) return b;
  return scryptSync(m, 'healwright-data-key-v1', 32);
}

/**
 * Single-user provider. Uses DATA_KEY when set (recommended: keep it outside
 * the data folder, e.g. in a secrets manager or the OS keychain). Otherwise it
 * creates a random key file next to the data, readable only by the owner, so a
 * fresh local install works with no setup. Old keys can be listed in
 * DATA_KEY_PREVIOUS (comma-separated) to read data written before a rotation.
 */
export class LocalKeyProvider implements KeyProvider {
  private active: DataKey;
  private all = new Map<string, DataKey>();
  readonly source: 'env' | 'file';

  constructor(dataDir: string, env: NodeJS.ProcessEnv = process.env) {
    let key: Buffer;
    if (env.DATA_KEY) {
      key = parseKey(env.DATA_KEY);
      this.source = 'env';
    } else {
      const file = path.join(dataDir, '.data-key');
      if (existsSync(file)) key = parseKey(readFileSync(file, 'utf8'));
      else {
        key = randomBytes(32);
        writeFileSync(file, key.toString('base64') + '\n', { mode: 0o600 });
      }
      try { chmodSync(file, 0o600); } catch { /* not supported on this filesystem */ }
      this.source = 'file';
    }
    this.active = { id: keyId(key), key };
    this.all.set(this.active.id, this.active);
    for (const old of (env.DATA_KEY_PREVIOUS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const k = parseKey(old);
      this.all.set(keyId(k), { id: keyId(k), key: k });
    }
  }

  // One key for every scope: a local install has a single tenant.
  activeKey() { return this.active; }
  keyById(_scope: string, id: string) { return this.all.get(id); }
}
