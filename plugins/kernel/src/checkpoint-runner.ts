import type { KernelHostPorts } from './index.js';
import type { Live, CheckpointRecord, Variable } from './kernel-types.js';
import { id } from './runner-io.js';

export type CheckpointRunner = Pick<KernelHostPorts, 'limits' | 'signal' | 'pump' | 'writeRunner'>;
type Save = { op: 'checkpoint'; maxBytes: number; maxObjectBytes: number };
type Restore = { op: 'restore'; packages: string[]; expectedNames: string[]; expectedCount: number; expectedBytes: number };
type Reply = { ok?: boolean; problem?: string };
type Saved = Reply & Partial<Pick<CheckpointRecord, 'bytes' | 'packages' | 'variables' | 'variablesOmitted' | 'skipped'>>;
type Restored = Reply & {
  failed?: { problem: string }[];
  variables?: { items?: Variable[]; omitted?: number };
  missingPackages?: string[];
};

export function checkpointRequest(host: CheckpointRunner, live: Live, dir: string, timeoutMs: number, request: Save): Promise<Saved>;
export function checkpointRequest(host: CheckpointRunner, live: Live, dir: string, timeoutMs: number, request: Restore): Promise<Restored>;
export function checkpointRequest(host: CheckpointRunner, live: Live, dir: string, timeoutMs: number, request: Save | Restore): Promise<Saved | Restored> {
  const saving = request.op === 'checkpoint';
  const lookId = id(saving ? 'cp-' : 'rs-');
  return new Promise(resolve => {
    const slow = setTimeout(() => host.signal(live, 'SIGINT'), timeoutMs);
    // Give up waiting, but keep the runner occupied until the matching reply or
    // disconnect. A late reply must never release a later operation.
    const giveUp = setTimeout(() => resolve({ ok: false, problem: saving ?
      'Saving the checkpoint took too long.' : 'Restoring the saved checkpoint took too long.' }), timeoutMs + host.limits.inspectGiveUpMs);
    const release = () => {
      clearTimeout(slow);
      clearTimeout(giveUp);
      if (live.looking?.id !== lookId) return false;
      live.looking = null;
      return true;
    };
    live.looking = { id: lookId, done: reply => {
      const current = release();
      resolve(reply);
      // Restoration is part of startup. Its caller publishes ready before pumping.
      if (current && saving) void host.pump(live);
    } };
    try {
      host.writeRunner(live, JSON.stringify({ ...request, id: lookId, dir, maxVariables: host.limits.maxVariables }) + '\n');
    } catch (error) {
      release();
      throw error;
    }
  });
}
