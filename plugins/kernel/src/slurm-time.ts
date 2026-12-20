// Slurm reports [days-]hours:minutes:seconds. Never turn an absent or
// unlimited time limit into a zero-second allocation.
export function slurmDurationMs(value?: string): number | null {
  const match = typeof value === 'string' && /^(?:(\d+)-)?(\d+):([0-5]\d):([0-5]\d)$/.exec(value);
  if (!match) return null;
  const ms = (((Number(match[1] ?? 0) * 24 + Number(match[2])) * 60 + Number(match[3])) * 60 + Number(match[4])) * 1000;
  return Number.isSafeInteger(ms) ? ms : null;
}

export function slurmEndMs(at: number, elapsed?: string, timeLimit?: string): number | null {
  const used = slurmDurationMs(elapsed), total = slurmDurationMs(timeLimit);
  if (used === null || !total || !Number.isFinite(at)) return null;
  const end = at + Math.max(0, total - used);
  return Number.isFinite(new Date(end).getTime()) ? end : null;
}

export function timeLeft(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(two).join(':');
}

// A short allocation must still have time for a cell before its first save.
export function slurmTiming(at: number, minutes: number, leadMs: number, elapsed?: string, timeLimit?: string) {
  const observed = slurmEndMs(at, elapsed, timeLimit);
  const limit = observed === null ? minutes * 60000 : slurmDurationMs(timeLimit)!;
  const end = observed ?? at + limit;
  return {
    endAt: new Date(end).toISOString(),
    saveAt: new Date(end - Math.min(leadMs, limit / 2)).toISOString(),
    source: observed === null ? 'request' as const : 'scheduler' as const,
  };
}
