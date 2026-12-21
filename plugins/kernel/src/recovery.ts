import type { SessionRecord } from './index.js';

// These are transport facts. Neither adapter owns the session transition.
export interface Attachment {
  sessionId?: string;
  pid: number | null;
  lastRunId?: string | null;
  firstSeq?: number;
  throughSeq?: number;
  scopedSignals?: boolean;
}
export type DispatchPhase = {
  startedAt: string;
  pid: number | null;
  language: string;
  notebook?: string;
  startNotice?: boolean;
  awaiting?: string;
  attempted?: string;
};
export type RecoveryDecision =
  | { state: 'blocked'; problem: string; consume: boolean }
  | { state: 'idle' | 'running' | 'unconfirmed' | 'not-received' };

export function recoverDispatch(record: SessionRecord, current: string | undefined, hello: Attachment,
    from: number, completed: (id: string) => boolean): RecoveryDecision {
  if ((hello.sessionId !== undefined && hello.sessionId !== record.sessionId) ||
      (!record.place?.slurm && record.pid && hello.pid !== record.pid)) {
    return { state: 'blocked', consume: false, problem: 'The session or interpreter identity changed. Verify the original session before continuing.' };
  }
  if ((hello.firstSeq !== undefined && hello.firstSeq > from + 1) ||
      (hello.throughSeq !== undefined && hello.throughSeq < from)) {
    return { state: 'blocked', consume: true, problem: replayGap(from + 1, hello.firstSeq ?? 0) };
  }
  const last = hello.lastRunId;
  if (last && last !== current && !completed(last)) {
    return { state: 'blocked', consume: false, problem: 'The supervisor reports an unfamiliar cell. Check the original session before continuing.' };
  }
  if (!current) return { state: 'idle' };
  if (last === undefined) return { state: 'unconfirmed' };
  return { state: last === current ? 'running' : 'not-received' };
}

export function replayGap(expected: number, received: number) {
  const range = received > expected ? expected + '–' + (received - 1) : 'from ' + expected;
  return 'The supervisor cannot replay frames ' + range + '. Output may be incomplete. Inspect the retained results and stop this session before starting another.';
}
