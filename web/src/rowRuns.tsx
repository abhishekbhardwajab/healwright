import { useEffect, useRef, useState } from 'react';
import type { Execution, TestCase } from '@model/actions';
import { rowLabel } from '@data/csv';
import { api } from './api';

export interface RowRun { label: string; execution?: Execution; error?: string }
export interface RowRuns {
  /** The latest round: which test, and one entry per row. */
  current: { testId: string; testName: string; rows: RowRun[] } | null;
  busy: boolean;
  start: (t: Pick<TestCase, 'id' | 'name' | 'dataRows'>) => void;
  stop: () => void;
  clear: () => void;
}

const ended = (e: Execution) => e.status !== 'running' && e.status !== 'queued' && !e.retry?.retried;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs a test once per row of its data, one run after the other, so rows that
 * share an account do not get in each other's way. Runs come in live over the
 * socket (`executions`); one that goes missing there is asked for.
 */
export function useRowRuns(executions: Record<string, Execution>, run: (testId: string, row: number) => Promise<string>): RowRuns {
  const [current, setCurrent] = useState<RowRuns['current']>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(executions);
  live.current = executions;
  const start_ = useRef(run);
  start_.current = run;
  const round = useRef({ stopped: true, execution: undefined as string | undefined });
  useEffect(() => () => { round.current.stopped = true; }, []);

  /** Follows a run, and the ones that repeat it after a failure, to the end. */
  const follow = async (id: string, me: typeof round.current, show: (e: Execution) => void): Promise<void> => {
    for (let n = 1; ; n++) {
      const next = Object.values(live.current).find((e) => e.retryOf === id);
      if (next) { id = next.id; me.execution = id; }
      const e = live.current[id];
      if (e) show(e);
      if (e && ended(e)) return;
      if (n % 20 === 0) { const got = await api.execution(id); show(got); if (ended(got)) return; }
      await pause(200);
    }
  };

  const start: RowRuns['start'] = (t) => {
    const rows = t.dataRows ?? [];
    if (busy || !rows.length) return;
    const me = { stopped: false, execution: undefined as string | undefined };
    round.current = me;
    setBusy(true);
    setCurrent({ testId: t.id, testName: t.name, rows: rows.map((r, i) => ({ label: rowLabel(r, i) })) });
    const set = (i: number, patch: Partial<RowRun>) => { if (round.current === me) setCurrent((c) => c && { ...c, rows: c.rows.map((r, k) => (k === i ? { ...r, ...patch } : r)) }); };
    void (async () => {
      for (let i = 0; i < rows.length && !me.stopped; i++) {
        try {
          me.execution = await start_.current(t.id, i);
          await follow(me.execution, me, (execution) => set(i, { execution }));
        } catch (e) { set(i, { error: (e as Error).message }); }
      }
      me.stopped = true;
      if (round.current === me) setBusy(false);
    })();
  };
  const stop = () => { const me = round.current; me.stopped = true; if (me.execution) void api.stopRun(me.execution).catch(() => {}); };
  return { current, busy, start, stop, clear: () => { if (!busy) setCurrent(null); } };
}
