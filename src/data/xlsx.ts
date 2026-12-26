/**
 * Reads the cells of an Excel workbook (.xlsx) as text. An .xlsx is a zip of
 * XML files; this unpacks only the ones it needs, with a limit on their
 * unpacked size. No Node imports and no dependencies: the studio reads the
 * file in the browser, the command line uses the same code.
 */
import { DataFileError } from './errors.js';
import { parseXml, type XmlNode } from './xml.js';

/** Unpacked size of one part, so a small file cannot unpack into gigabytes. */
const MAX_PART = 20 * 1024 * 1024;
const broken = () => new DataFileError('This Excel file could not be read. Open it in Excel and save it again as .xlsx, or save the sheet as CSV.');

interface Entry { method: number; size: number; offset: number }

function directory(b: Uint8Array): Map<string, Entry> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let end = b.length - 22;
  while (end >= 0 && end > b.length - 22 - 65536 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0 || v.getUint32(end, true) !== 0x06054b50) throw broken();
  const out = new Map<string, Entry>();
  let p = v.getUint32(end + 16, true);
  for (let n = v.getUint16(end + 10, true); n > 0; n--) {
    if (v.getUint32(p, true) !== 0x02014b50) throw broken();
    const nameLen = v.getUint16(p + 28, true);
    out.set(new TextDecoder().decode(b.subarray(p + 46, p + 46 + nameLen)), { method: v.getUint16(p + 10, true), size: v.getUint32(p + 20, true), offset: v.getUint32(p + 42, true) });
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}

async function unpack(b: Uint8Array, e: Entry): Promise<string> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const start = e.offset + 30 + v.getUint16(e.offset + 26, true) + v.getUint16(e.offset + 28, true);
  const packed = b.subarray(start, start + e.size);
  if (e.method === 0) return new TextDecoder().decode(packed);
  if (e.method !== 8) throw broken();
  const reader = new Blob([packed as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > MAX_PART) { void reader.cancel().catch(() => {}); throw new DataFileError('This Excel file is too large. Save the sheet you need as CSV.'); }
    text += decoder.decode(value, { stream: true });
  }
}

const kids = (n: XmlNode | undefined, name: string) => n?.children.filter((c) => c.name === name) ?? [];
const kid = (n: XmlNode | undefined, name: string) => n?.children.find((c) => c.name === name);
const attr = (n: XmlNode | undefined, name: string) => n?.attrs.find(([k]) => k === name)?.[1];
/** Text of a string that may be split into runs with their own formatting; reading aids (rPh) are left out. */
const richText = (n: XmlNode | undefined): string => (n ? kids(n, 't').map((t) => t.text).join('') + kids(n, 'r').map(richText).join('') : '');

/** Built-in date formats; custom ones are recognised by their day, month, year or hour letters. */
const dateFormat = (id: number, code?: string) => (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (!!code && /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')));

function dateText(serial: number, from1904: boolean): string {
  const iso = new Date(Math.round((serial + (from1904 ? 1462 : 0) - 25569) * 86400) * 1000).toISOString();
  const day = iso.slice(0, 10), time = iso.slice(11, 19).replace(/:00$/, '');
  if (serial >= 0 && serial < 1) return time;
  return Number.isInteger(serial) ? day : `${day} ${time}`;
}

const column = (ref: string) => { let n = 0; for (const c of ref.replace(/[^A-Z]/gi, '').toUpperCase()) n = n * 26 + c.charCodeAt(0) - 64; return n - 1; };

/** All rows of one sheet (the first visible one unless named), and the names of the sheets there are. */
export async function readXlsx(bytes: Uint8Array, sheet?: string): Promise<{ sheets: string[]; sheet: string; rows: string[][] }> {
  try {
    const files = directory(bytes);
    const part = async (name: string) => { const e = files.get(name); return e ? parseXml(await unpack(bytes, e)) : undefined; };
    const book = await part('xl/workbook.xml');
    if (!book) throw broken();
    const rels = new Map(kids(await part('xl/_rels/workbook.xml.rels'), 'Relationship').map((r) => [attr(r, 'Id'), attr(r, 'Target') ?? '']));
    const all = kids(kid(book, 'sheets'), 'sheet').filter((s) => (attr(s, 'state') ?? 'visible') === 'visible');
    const picked = sheet === undefined ? all[0] : all.find((s) => attr(s, 'name') === sheet);
    if (!picked) throw new DataFileError(sheet === undefined ? 'This Excel file has no visible sheet' : `This Excel file has no sheet called "${sheet}"`);
    const target = rels.get(attr(picked, 'id')) ?? '';
    const shared = kids(await part('xl/sharedStrings.xml'), 'si').map(richText);
    const styles = await part('xl/styles.xml');
    const custom = new Map(kids(kid(styles, 'numFmts'), 'numFmt').map((f) => [Number(attr(f, 'numFmtId')), attr(f, 'formatCode')]));
    const isDate = kids(kid(styles, 'cellXfs'), 'xf').map((x) => { const id = Number(attr(x, 'numFmtId') ?? 0); return dateFormat(id, custom.get(id)); });
    const from1904 = /^(1|true)$/.test(attr(kid(book, 'workbookPr'), 'date1904') ?? '');
    const data = kid(await part(target.startsWith('/') ? target.slice(1) : `xl/${target}`), 'sheetData');
    const value = (c: XmlNode): string => {
      const v = kid(c, 'v')?.text ?? '';
      switch (attr(c, 't')) {
        case 's': return shared[Number(v)] ?? '';
        case 'inlineStr': return richText(kid(c, 'is'));
        case 'b': return v === '1' ? 'true' : 'false';
        case 'str': case 'e': case 'd': return v;
        default: {
          const n = Number(v);
          if (v === '' || !Number.isFinite(n)) return v;
          // 15 digits is what Excel itself keeps: 0.1 + 0.2 reads 0.3.
          return isDate[Number(attr(c, 's') ?? 0)] ? dateText(n, from1904) : String(Number(n.toPrecision(15)));
        }
      }
    };
    const rows = kids(data, 'row').map((r) => {
      const cells: string[] = [];
      kids(r, 'c').forEach((c, i) => {
        const at = attr(c, 'r') ? column(attr(c, 'r')!) : i;
        if (at < 0 || at > 16383) return;
        while (cells.length < at) cells.push('');
        cells[at] = value(c);
      });
      return cells;
    });
    return { sheets: all.map((s) => attr(s, 'name') ?? ''), sheet: attr(picked, 'name') ?? '', rows };
  } catch (e) {
    throw e instanceof DataFileError ? e : broken();
  }
}
