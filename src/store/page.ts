/**
 * Cursor paging over lists sorted newest first. The cursor is the last item's
 * time and id, so items added or removed while someone pages through neither
 * repeat nor hide the others (as counting an offset would).
 */
export interface Cursor { at: number; id: string }

export const encodeCursor = (c: Cursor) => `${c.at}_${c.id}`;

export function parseCursor(v: string): Cursor | undefined {
  const m = /^(\d{1,16})_(.{1,300})$/.exec(v);
  return m ? { at: Number(m[1]), id: m[2] } : undefined;
}

/** Newest first; same moment: by id, so the order is always the same. */
export const newestFirst = (a: Cursor, b: Cursor) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** One page of a newest-first list, and the cursor of the next one if there is more. */
export function pageOf<T>(sorted: T[], key: (t: T) => Cursor, limit: number, after?: Cursor): { items: T[]; next?: string } {
  const rest = after ? sorted.filter((t) => newestFirst(after, key(t)) < 0) : sorted;
  const items = rest.slice(0, limit);
  return { items, next: rest.length > limit ? encodeCursor(key(items[items.length - 1])) : undefined };
}
