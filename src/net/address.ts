import { isIP } from 'node:net';

/**
 * True for loopback, private, link-local, CGNAT, multicast, reserved and other
 * non-public addresses, and for anything that is not an IP address at all.
 * Shared by the integrations HTTP client and the browser network guard.
 */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113);
  }
  if (v === 6) {
    const x = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    if (x === '::' || x === '::1') return true;
    // IPv4-mapped (::ffff:a.b.c.d) and the deprecated IPv4-compatible form (::a.b.c.d).
    const dotted = x.match(/^::(?:ffff:(?:0:)?)?(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return isPrivateAddress(dotted[1]);
    if (/^::(ffff:(0:)?)?[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(x)) return true; // same, hex form: treat as private
    const groups = expand(x);
    if (!groups) return true;
    const first = groups[0];
    // 6to4 (2002::/16) carries an IPv4 address in the next 32 bits.
    if (first === 0x2002) return isPrivateAddress(`${groups[1] >> 8}.${groups[1] & 255}.${groups[2] >> 8}.${groups[2] & 255}`);
    return (first & 0xfe00) === 0xfc00 /* fc00::/7 */ || (first & 0xffc0) === 0xfe80 /* fe80::/10 */ || (first & 0xff00) === 0xff00 /* multicast */
      || (first === 0x64 && groups[1] === 0xff9b) /* NAT64 */ || (first === 0x2001 && groups[1] === 0xdb8) /* docs */
      || (first === 0x2001 && groups[1] === 0) /* Teredo */ || (first === 0x100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) /* discard */
      || groups.slice(0, 6).every((g) => g === 0); // anything else in ::/96
  }
  return true; // not an address at all: refuse
}

/** Eight 16-bit groups of an IPv6 address (no embedded IPv4), or undefined. */
function expand(x: string): number[] | undefined {
  const [head, tail, extra] = x.split('::');
  if (extra !== undefined) return undefined;
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  if (tail === undefined && h.length !== 8) return undefined;
  const fill = 8 - h.length - t.length;
  if (fill < 0) return undefined;
  const all = [...h, ...Array(tail === undefined ? 0 : fill).fill('0'), ...t];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return all.map((g) => parseInt(g, 16));
}
