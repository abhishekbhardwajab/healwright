/**
 * A small XML reader for test data files. No Node imports: the studio uses it
 * in the browser. It never loads anything and does not expand entities of a
 * DOCTYPE, so a file cannot read other files or blow itself up.
 */
import { DataFileError } from './errors.js';

export interface XmlNode { name: string; attrs: Array<[string, string]>; children: XmlNode[]; text: string }

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
/** `soap:Body` is `Body`: prefixes only say which standard a name comes from. */
const local = (n: string) => n.slice(n.indexOf(':') + 1);
const MAX_DEPTH = 100;

export function parseXml(text: string): XmlNode {
  const top: XmlNode = { name: '', attrs: [], children: [], text: '' };
  const stack: Array<{ node: XmlNode; raw: string }> = [{ node: top, raw: '' }];
  const fail = (at: number, why: string): never => { throw new DataFileError(`This XML is broken on line ${text.slice(0, at).split('\n').length}: ${why}`); };
  const until = (mark: string, from: number, what: string) => { const e = text.indexOf(mark, from); return e < 0 ? fail(from, `${what} is not closed`) : e; };
  let i = 0;
  while (i < text.length) {
    const here = stack[stack.length - 1].node;
    if (text[i] !== '<') {
      const e = text.indexOf('<', i);
      const end = e < 0 ? text.length : e;
      here.text += decode(text.slice(i, end));
      i = end;
    } else if (text.startsWith('<!--', i)) i = until('-->', i + 4, 'a comment') + 3;
    else if (text.startsWith('<![CDATA[', i)) { const e = until(']]>', i + 9, 'a CDATA block'); here.text += text.slice(i + 9, e); i = e + 3; }
    else if (text.startsWith('<?', i)) i = until('?>', i + 2, 'a <? … ?> line') + 2;
    else if (text.startsWith('<!', i)) {
      // <!DOCTYPE … [ … ]>: skipped as a whole.
      const e = until('>', i, 'the DOCTYPE');
      const open = text.indexOf('[', i);
      i = open >= 0 && open < e ? until('>', until(']', open, 'the DOCTYPE'), 'the DOCTYPE') + 1 : e + 1;
    } else if (text[i + 1] === '/') {
      const e = until('>', i, 'a closing tag');
      const raw = text.slice(i + 2, e).trim();
      const open = stack[stack.length - 1];
      if (stack.length === 1 || open.raw !== raw) fail(i, stack.length === 1 ? `</${raw}> was never opened` : `</${raw}> closes <${open.raw}>`);
      stack.pop();
      i = e + 1;
    } else {
      const m = /^<([^\s/>=<"']+)/.exec(text.slice(i, i + 300));
      if (!m) return fail(i, 'a "<" that starts no tag (write it as &lt;)');
      const node: XmlNode = { name: local(m[1]), attrs: [], children: [], text: '' };
      let p = i + m[0].length;
      const attr = /\s*([^\s=/>"'<]+)\s*=\s*("[^"<]*"|'[^'<]*')/y;
      for (;;) {
        attr.lastIndex = p;
        const a = attr.exec(text);
        if (!a) break;
        p = attr.lastIndex;
        if (!/^xmlns(:|$)|^xsi:/.test(a[1])) node.attrs.push([local(a[1]), decode(a[2].slice(1, -1))]);
      }
      while (/\s/.test(text[p] ?? '')) p++;
      const selfClosed = text.startsWith('/>', p);
      if (!selfClosed && text[p] !== '>') fail(i, `the tag <${m[1]}> is not written correctly`);
      here.children.push(node);
      if (!selfClosed) {
        if (stack.length > MAX_DEPTH) fail(i, `tags are nested more than ${MAX_DEPTH} deep`);
        stack.push({ node, raw: m[1] });
      }
      i = p + (selfClosed ? 2 : 1);
    }
  }
  if (stack.length > 1) fail(text.length, `<${stack[stack.length - 1].raw}> is never closed`);
  if (!top.children.length) throw new DataFileError('There is no XML in this file');
  return top.children[0];
}

const isLeaf = (n: XmlNode) => !n.children.length;

/** The elements that repeat and hold the data: <users><user/><user/></users> gives the users, however deep they are. */
export function xmlRecords(root: XmlNode): XmlNode[] {
  const queue = [root];
  for (let q = 0; q < queue.length; q++) {
    const n = queue[q];
    const groups = new Map<string, XmlNode[]>();
    for (const c of n.children) groups.set(c.name, [...(groups.get(c.name) ?? []), c]);
    const best = [...groups.values()].sort((a, b) => b.length - a.length)[0];
    // Plain repeated values next to other fields (two <phone> of one <user>) are fields, not records.
    if (best?.length > 1 && (best.some((c) => !isLeaf(c) || c.attrs.length) || groups.size === 1)) return best;
    queue.push(...n.children);
  }
  // Nothing repeats: one record, inside however many wrappers.
  let n = root;
  while (n.children.length === 1 && (!isLeaf(n.children[0]) || n.children[0].attrs.length) && !n.attrs.length) n = n.children[0];
  return [n];
}

/** One element as columns: attributes and child elements by name, nested ones as parent.child. */
export function flattenXml(n: XmlNode): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (x: XmlNode, prefix: string) => {
    for (const [k, v] of x.attrs) out.push([prefix + k, v]);
    const own = x.text.trim();
    if (own || (isLeaf(x) && !x.attrs.length)) out.push([prefix ? prefix.slice(0, -1) : x.name, own]);
    for (const c of x.children) walk(c, `${prefix}${c.name}.`);
  };
  walk(n, '');
  return out;
}
