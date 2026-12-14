import { gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';
import { SuiteError } from './types.js';

/**
 * Unpacks uploaded test suites (.zip, .tar.gz / .tgz, .tar) in memory, with
 * no external tools, and refuses anything that could write outside the
 * suite's folder: absolute paths, "..", drive letters, links and device
 * files. Sizes are capped so a small archive cannot expand into gigabytes.
 */

export interface ArchiveFile {
  /** Forward-slash path relative to the suite root, already checked. */
  path: string;
  data: Buffer;
  /** Keeps the executable bit (run-tests.sh, gradlew, mvnw). */
  executable: boolean;
}

export interface ArchiveLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = { maxFiles: 20_000, maxTotalBytes: 300 * 1024 * 1024, maxFileBytes: 100 * 1024 * 1024 };

/** Folders that are rebuilt by setup anyway and only make uploads huge. Skipped on unpack. */
const SKIPPED_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.gradle', '.idea', '.vs']);

/** Checks and normalises one entry path. Returns undefined for entries to skip silently (folders, junk). */
export function safeEntryPath(raw: string): string | undefined {
  const p = raw.replace(/\\/g, '/');
  if (p.includes('\0')) throw new SuiteError(`Unsafe path in archive: ${JSON.stringify(raw.slice(0, 80))}`);
  if (/^\/|^[a-zA-Z]:/.test(p)) throw new SuiteError(`Archive entry has an absolute path: ${raw.slice(0, 120)}`);
  const parts = p.split('/').filter((x) => x !== '' && x !== '.');
  if (parts.some((x) => x === '..')) throw new SuiteError(`Archive entry goes outside the suite folder: ${raw.slice(0, 120)}`);
  if (!parts.length) return undefined;
  if (parts.some((x) => SKIPPED_DIRS.has(x)) || parts[0] === '__MACOSX' || parts.at(-1) === '.DS_Store') return undefined;
  if (parts.some((x) => x.length > 255)) throw new SuiteError('Archive entry name is too long');
  return parts.join('/');
}

class Collector {
  files: ArchiveFile[] = [];
  total = 0;
  seen = new Set<string>();
  constructor(private limits: ArchiveLimits) {}
  add(rawPath: string, data: Buffer, executable: boolean) {
    const p = safeEntryPath(rawPath);
    if (!p) return;
    if (data.length > this.limits.maxFileBytes) throw new SuiteError(`${p} is larger than ${Math.round(this.limits.maxFileBytes / 1048576)} MB`);
    this.total += data.length;
    if (this.total > this.limits.maxTotalBytes) throw new SuiteError(`The archive unpacks to more than ${Math.round(this.limits.maxTotalBytes / 1048576)} MB. Leave out node_modules, build output and videos.`);
    if (this.seen.has(p)) { this.files = this.files.filter((f) => f.path !== p); } else this.seen.add(p);
    if (this.files.length >= this.limits.maxFiles) throw new SuiteError(`The archive has more than ${this.limits.maxFiles} files`);
    this.files.push({ path: p, data, executable });
  }
}

export function archiveKind(name: string, data: Buffer): 'zip' | 'tgz' | 'tar' {
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) return 'zip';
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) return 'tgz';
  if (data.length >= 262 && data.toString('latin1', 257, 262) === 'ustar') return 'tar';
  if (/\.zip$/i.test(name)) return 'zip';
  if (/\.(tgz|tar\.gz)$/i.test(name)) return 'tgz';
  if (/\.tar$/i.test(name)) return 'tar';
  throw new SuiteError('Upload a .zip or .tar.gz of the test project');
}

export function unpackArchive(name: string, data: Buffer, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS): ArchiveFile[] {
  const kind = archiveKind(name, data);
  const c = new Collector(limits);
  if (kind === 'zip') readZip(data, c, limits);
  else {
    let tar = data;
    if (kind === 'tgz') {
      try { tar = gunzipSync(data, { maxOutputLength: limits.maxTotalBytes + 10 * 1024 * 1024 }); }
      catch (e) { throw new SuiteError(/maxOutputLength|buffer/i.test((e as Error).message) ? 'The archive unpacks to too much data' : 'The .tar.gz file is damaged'); }
    }
    readTar(tar, c);
  }
  if (!c.files.length) throw new SuiteError('The archive has no files');
  return stripCommonRoot(c.files);
}

/** "my-tests/pom.xml, my-tests/src/..." → "pom.xml, src/...": archives made by zipping a folder. */
function stripCommonRoot(files: ArchiveFile[]): ArchiveFile[] {
  const first = files[0].path.split('/')[0];
  if (!files.every((f) => f.path.startsWith(first + '/'))) return files;
  return files.map((f) => ({ ...f, path: f.path.slice(first.length + 1) }));
}

// --- tar -----------------------------------------------------------------------------------

function readTar(buf: Buffer, c: Collector) {
  let off = 0;
  let longName: string | undefined;
  let paxPath: string | undefined;
  const str = (o: number, n: number) => { const s = buf.subarray(o, o + n); const z = s.indexOf(0); return s.subarray(0, z < 0 ? n : z).toString('utf8'); };
  const oct = (o: number, n: number) => {
    // GNU base-256 for big sizes: refuse (no single test file is 8 GB).
    if (buf[o] & 0x80) throw new SuiteError('Archive entry is too large');
    const s = str(o, n).trim();
    return s ? parseInt(s, 8) : 0;
  };
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const size = oct(off + 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const mode = oct(off + 100, 8);
    let name = str(off, 100);
    if (buf.toString('latin1', off + 257, off + 262) === 'ustar') {
      const prefix = str(off + 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const dataStart = off + 512;
    if (dataStart + size > buf.length) throw new SuiteError('The tar file is cut short');
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0+$/, ''); continue; }
    if (type === 'x') { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8')); paxPath = m?.[1]; continue; }
    if (type === 'g') continue;
    const full = paxPath ?? longName ?? name;
    longName = paxPath = undefined;
    if (type === '0' || type === '\0' || type === '7') c.add(full, Buffer.from(data), (mode & 0o111) !== 0);
    else if (type === '5') safeEntryPath(full); // folders: only checked
    else if (type === '1' || type === '2') throw new SuiteError(`Links are not allowed in uploaded suites (${full.slice(0, 120)}). Replace them with the real files.`);
    // devices, fifos: ignored
  }
}

// --- zip -----------------------------------------------------------------------------------

function readZip(buf: Buffer, c: Collector, limits: ArchiveLimits) {
  // End of central directory: last 22..65557 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new SuiteError('The .zip file is damaged (no central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new SuiteError('ZIP64 archives are not supported; use .tar.gz for very large suites');
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new SuiteError('The .zip file is damaged');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const external = buf.readUInt32LE(p + 38);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) { safeEntryPath(name); continue; }
    const unixMode = madeBy === 3 ? external >>> 16 : 0;
    if ((unixMode & 0o170000) === 0o120000) throw new SuiteError(`Links are not allowed in uploaded suites (${name.slice(0, 120)}). Replace them with the real files.`);
    if (flags & 1) throw new SuiteError('Password-protected archives are not supported');
    if (size > limits.maxFileBytes) throw new SuiteError(`${name.slice(0, 120)} is larger than ${Math.round(limits.maxFileBytes / 1048576)} MB`);
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) throw new SuiteError('The .zip file is damaged');
    const start = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) }); }
      catch { throw new SuiteError(`Could not unpack ${name.slice(0, 120)} (damaged, or bigger than it claims)`); }
    } else throw new SuiteError(`${name.slice(0, 120)} uses a compression method this server does not read; re-zip with standard (deflate) compression`);
    if (data.length !== size) throw new SuiteError(`${name.slice(0, 120)} is damaged`);
    c.add(name, data, (unixMode & 0o111) !== 0);
  }
}

// --- writing (tests and the CLI pack suites with these) --------------------------------------

/** Builds a .tar.gz from files (used by `healwright suites upload` and tests). */
export function packTarGz(files: Array<{ path: string; data: Buffer | string; mode?: number }>): Buffer {
  return gzipSync(packTar(files));
}

export function packTar(files: Array<{ path: string; data: Buffer | string; mode?: number; type?: string; linkname?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const f of files) {
    const data = typeof f.data === 'string' ? Buffer.from(f.data) : f.data;
    const h = Buffer.alloc(512);
    h.write(f.path.slice(0, 100), 0, 'utf8');
    h.write(((f.mode ?? 0o644) & 0o7777).toString(8).padStart(7, '0') + '\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
    h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write(f.type ?? '0', 156, 'latin1');
    if (f.linkname) h.write(f.linkname.slice(0, 100), 157, 'utf8');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
