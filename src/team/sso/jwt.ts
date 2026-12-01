import { constants, createPublicKey, verify as cryptoVerify, type JsonWebKeyInput, type KeyObject } from 'node:crypto';

type Jwk = { kty?: string; kid?: string; use?: string; alg?: string; [k: string]: unknown };

/**
 * Just enough JOSE to verify an OpenID Connect ID token: compact JWS with the
 * RS*, PS* and ES* algorithms, keys from the provider's JWKS. No dependency.
 * "none" and HMAC algorithms are never accepted.
 */

export type JwtClaims = Record<string, unknown> & {
  iss?: string; sub?: string; aud?: string | string[]; exp?: number; iat?: number; nbf?: number; nonce?: string; azp?: string;
};

interface JwtHeader { alg?: string; kid?: string; typ?: string }

const ALGS: Record<string, { hash: string; kty: 'RSA' | 'EC'; pss?: boolean; ecBytes?: number }> = {
  RS256: { hash: 'sha256', kty: 'RSA' }, RS384: { hash: 'sha384', kty: 'RSA' }, RS512: { hash: 'sha512', kty: 'RSA' },
  PS256: { hash: 'sha256', kty: 'RSA', pss: true }, PS384: { hash: 'sha384', kty: 'RSA', pss: true }, PS512: { hash: 'sha512', kty: 'RSA', pss: true },
  ES256: { hash: 'sha256', kty: 'EC', ecBytes: 32 }, ES384: { hash: 'sha384', kty: 'EC', ecBytes: 48 }, ES512: { hash: 'sha512', kty: 'EC', ecBytes: 66 },
};
export const SUPPORTED_ALGS = Object.keys(ALGS);

export class JwtError extends Error {}

const b64json = <T>(s: string): T => {
  try { return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as T; } catch { throw new JwtError('Malformed token'); }
};

export function decodeJwt(token: string): { header: JwtHeader; claims: JwtClaims; signingInput: string; signature: Buffer } {
  const parts = token.split('.');
  if (parts.length !== 3) throw new JwtError('Malformed token');
  const header = b64json<JwtHeader>(parts[0]);
  const claims = b64json<JwtClaims>(parts[1]);
  if (!claims || typeof claims !== 'object') throw new JwtError('Malformed token');
  return { header, claims, signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') };
}

/** A provider's signing keys, fetched from jwks_uri and refreshed when an unknown key id shows up (key rotation). */
export class JwksCache {
  private keys = new Map<string, { jwk: Jwk; key: KeyObject }>();
  private fetchedAt = 0;
  private inflight?: Promise<void>;

  constructor(private uri: string, private fetchImpl: typeof fetch = fetch, private minRefreshMs = 60_000) {}

  private async refresh() {
    this.inflight ??= (async () => {
      try {
        const res = await this.fetchImpl(this.uri, { headers: { accept: 'application/json' } });
        if (!res.ok) throw new JwtError(`Could not fetch signing keys (${res.status})`);
        const body = await res.json() as { keys?: Array<Jwk> };
        const next = new Map<string, { jwk: Jwk; key: KeyObject }>();
        for (const jwk of body.keys ?? []) {
          if (jwk.use && jwk.use !== 'sig') continue;
          if (jwk.kty !== 'RSA' && jwk.kty !== 'EC') continue;
          try { next.set(jwk.kid ?? '', { jwk, key: createPublicKey({ key: jwk, format: 'jwk' } as JsonWebKeyInput) }); } catch { /* skip unusable keys */ }
        }
        this.keys = next;
        this.fetchedAt = Date.now();
      } finally { this.inflight = undefined; }
    })();
    return this.inflight;
  }

  async get(kid: string | undefined, kty: string) {
    const find = () => {
      if (kid !== undefined) return this.keys.get(kid);
      // No kid: only unambiguous when the provider publishes a single key of the right type.
      const c = [...this.keys.values()].filter((k) => k.jwk.kty === kty);
      return c.length === 1 ? c[0] : undefined;
    };
    let k = find();
    if (!k && (this.fetchedAt === 0 || Date.now() - this.fetchedAt > this.minRefreshMs)) { await this.refresh(); k = find(); }
    return k;
  }
}

/** Verifies the signature of a compact JWS with a key from the JWKS. Returns the claims; checks no claims. */
export async function verifyJwtSignature(token: string, jwks: JwksCache, allowedAlgs: string[] = SUPPORTED_ALGS): Promise<JwtClaims> {
  const { header, claims, signingInput, signature } = decodeJwt(token);
  const alg = header.alg ?? '';
  const spec = ALGS[alg];
  if (!spec || !allowedAlgs.includes(alg)) throw new JwtError(`Token algorithm "${alg}" is not accepted`);
  const k = await jwks.get(header.kid, spec.kty);
  if (!k) throw new JwtError('Token was signed with an unknown key');
  if (k.jwk.kty !== spec.kty || (k.jwk.alg && k.jwk.alg !== alg)) throw new JwtError('Token key does not match its algorithm');
  const ok = spec.kty === 'EC'
    ? signature.length === spec.ecBytes! * 2 && cryptoVerify(spec.hash, Buffer.from(signingInput), { key: k.key, dsaEncoding: 'ieee-p1363' }, signature)
    : cryptoVerify(spec.hash, Buffer.from(signingInput), spec.pss ? { key: k.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 + (spec.hash === 'sha384' ? 16 : spec.hash === 'sha512' ? 32 : 0) } : k.key, signature);
  if (!ok) throw new JwtError('Token signature is not valid');
  return claims;
}
