/**
 * Regular expressions written by test authors run on the studio server (network
 * rules match every request a page makes; API checks, URL waits and native or
 * desktop text checks match in Node). A pattern with nested repetition such as
 * /(a+)+$/ can take minutes on a short input and freeze the whole server for
 * every user (ReDoS). These checks refuse the shapes that cause it: a repeated
 * group that itself repeats, and back-references. Patterns longer than
 * MAX_PATTERN are refused too.
 */
export const MAX_PATTERN = 500;

export class UnsafeRegexError extends Error {}

/** Why a pattern is unsafe to run on the server, or undefined. */
export function unsafeRegexReason(source: string): string | undefined {
  if (source.length > MAX_PATTERN) return `it is longer than ${MAX_PATTERN} characters`;
  // Group stack: does the group (so far) contain an unbounded repetition?
  const stack: boolean[] = [false];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      const n = source[i + 1] ?? '';
      if (!inClass && /[1-9]/.test(n)) return 'back-references can make matching very slow';
      if (!inClass && n === 'k' && source[i + 2] === '<') return 'back-references can make matching very slow';
      i++;
      continue;
    }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c === '(') { stack.push(false); continue; }
    const repeatAt = (j: number) => {
      const r = source[j];
      if (r === '*' || r === '+') return true;
      if (r === '{') { const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(j)); return !!m && (m[2] !== undefined && (m[3] === '' || Number(m[3]) > 1)); }
      return false;
    };
    if (c === ')') {
      const inner = stack.length > 1 ? stack.pop()! : false;
      if (inner && repeatAt(i + 1)) return 'a repeated group contains another repetition (like (a+)+), which can make matching take minutes';
      if (inner || repeatAt(i + 1)) stack[stack.length - 1] = stack[stack.length - 1] || inner || repeatAt(i + 1);
      continue;
    }
    if (repeatAt(i)) stack[stack.length - 1] = true;
  }
  return undefined;
}

/** new RegExp, refusing patterns that could freeze the server. */
export function safeRegExp(source: string, flags?: string): RegExp {
  const why = unsafeRegexReason(source);
  if (why) throw new UnsafeRegexError(`The pattern ${source.length > 60 ? source.slice(0, 60) + '…' : source} is not allowed: ${why}.`);
  return new RegExp(source, flags);
}
