

// The protected resources are this machine's processes and memory, and the project's state
// folder. Each notebook has at most one session per language, and at most maxSessions sessions
// run at once in a project: a cell or start that would begin another is refused, naming the live
// ones, until one is stopped. At most maxQueued cells wait in each session. A
// cell keeps up to maxOutputBytes across its earliest and latest output, or
// maxSavedOutputBytes on explicit request if the project can reserve it.
// More than maxOutputSegments interleaved streams also trigger a marked gap.
// Each cell has at most maxPlots
// plots of at most maxPlotBytes each, each with a figure record of at most maxFigureBytes; at
// most maxCells cells are kept, the oldest going first with their plots. The session lists at
// most maxVariables variables. A run waits at most maxWaitMs for its cell. What a session's own
// code allocates is not bounded here.
// Reading a value shows at most inspectColumns columns, a page of at most 200 rows, elements or
// parts (inspectRows unless asked), cells of inspectCellChars characters and a printed form of
// inspectTextBytes; a table sorts only up to inspectSortRows rows. A reading that takes longer
// than inspectTimeoutMs is interrupted, and the session waits for it no longer than
// inspectGiveUpMs more before the caller is told. A reading asked for the picture of what an R
// value draws when it is printed keeps a PNG of at most inspectPictureBytes; a larger one is
// left out with the reason, and the rest of the reading stays.
// While a cell runs, a local R session on Unix answers readings from a fork of itself made when
// the cell started. The fork shares the session's memory until either of them changes a page,
// so the cell may come to hold a second time what it changes of what the session held: a
// session whose values take more than inspectForkShare of this machine's memory, by R's own
// count, is not forked (0: none ever is), and a reading then answers busy until the cell ends,
// as it does for every other session. A fork that has not said within inspectForkStartMs
// whether it is there is not waited for.
// A cell names at most this many project files it read or wrote.
export const lineageLimits = { files: 32 };
// Places: at most maxPlaces are named. A session on a server that is not ready within
// remoteStartTimeoutMs is ended; checking a place, listing a folder there and sending a signal
// end after their times. A listing names at most remoteEntries entries from at most
// remoteListBytes; a file larger than remoteCopyBytes is not copied, and a copy ends after
// remoteCopyTimeoutMs. The newest maxCopies copies are recorded. Reading Hoploom's registry ends
// after serverctlReadMs; a session through Hoploom lasts at most serverctlSessionS, Hoploom's
// own limit for a command, after which Hoploom ends it; a server's skill is read up to
// serverSkillBytes.
// After maxReceipts detailed replies, keep compact identities in the project's
// kernel state. At maxRetiredRequests refuse new work rather than forget a retry.
// Flush large closed outputs together. Until the count or 4 MiB is
// reached they remain inline and durable under the same output/cell limits.
// Bound repeated inline output in the three durable snapshots per cell.
// Shorter batches cut write volume on Linux. More frequent page syncs
// raise tail latency on macOS. Retain the existing Windows default.
const outputBatchCells: number = process.platform === 'linux' ? 8 : process.platform === 'darwin' ? 16 : 32;
function parseIdleDetachMs(): number {
  const raw = process.env.RHO_KERNEL_IDLE_DETACH_MS;
  if (!raw) return 24 * 3600 * 1000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 24 * 3600 * 1000;
  return Math.max(5000, Math.min(7 * 24 * 3600 * 1000, Math.trunc(parsed)));
}
const defaultIdleDetachMs: number = parseIdleDetachMs();
export const kernelLimits = { outputBatchCells, maxHistoryEvents: 16, maxCells: 500, maxReceipts: 4096, maxRetiredRequests: 65536, maxCheckpointRequests: 65536, maxSessions: 8, maxQueued: 16, maxCodeBytes: 65536, maxOutputBytes: 256 * 1024, maxSavedOutputBytes: 1024 * 1024, maxProjectSavedOutputBytes: 8 * 1024 * 1024, maxOutputSegments: 2048, maxPlots: 8, maxPlotBytes: 4 * 1024 * 1024, maxFigureBytes: 16 * 1024 * 1024, maxVariables: 200, maxWaitMs: 600000, startTimeoutMs: 30000, stopGraceMs: 3000, maxEndedSessions: 20,
  // Completing a line: a line of at most completeLineChars is asked of the session, which gives
  // at most completeItems names and counts the rest; one that has not answered within
  // completeTimeoutMs is interrupted and the answer is timeout.
  completeItems: 200, completeTimeoutMs: 2000, completeLineChars: 4096,
  // Per live session, evict the oldest inspected pages first. Plot previews reuse existing PNGs.
  inspectSnapshotBytes: 4 * 1024 * 1024, inspectRows: 50, inspectColumns: 50, inspectChildren: 200, inspectCellChars: 120, inspectTextBytes: 16 * 1024, inspectSortRows: 1000000, inspectTimeoutMs: 10000, inspectGiveUpMs: 5000, inspectForkShare: 0.25, inspectForkStartMs: 2000, inspectPictureBytes: 1024 * 1024, maxInspectedFigures: 24,
  maxPlaces: 16, remoteStartTimeoutMs: 90000, remoteCheckTimeoutMs: 60000, remoteListTimeoutMs: 30000, remoteSignalTimeoutMs: 15000, remoteEntries: 500, remoteListBytes: 1024 * 1024, remoteCopyBytes: 64 * 1024 * 1024, remoteCopyTimeoutMs: 600000, maxCopies: 500,
  // End a slow or oversized resource check without touching the runner.
  remoteResourceTimeoutMs: 18000, remoteResourceBytes: 16384,
  // Close unused file connections and refuse extra reads beyond the per-place queue.
  remoteBrowseIdleMs: 300000, remoteBrowseQueue: 16,
  serverctlReadMs: 15000, serverctlSessionS: 7 * 24 * 3600, serverSkillBytes: 256 * 1024,
  // Checkpoints and resident local supervision: automatic checkpoints on stop stay within
  // checkpointAutoBytes (and checkpointAutoObjectBytes per value) and checkpointAutoTimeoutMs so
  // stopping never stalls on a multi-gigabyte matrix; explicit kernel.checkpoint calls allow up to
  // checkpointManualBytes and checkpointManualTimeoutMs. Protected resource for detached local
  // supervisors: host processes, memory and local sockets; detached supervisors without an attached
  // host end after idleDetachMs (default 24 hours, configurable via limits or RHO_KERNEL_IDLE_DETACH_MS)
  // and clean up their lease and socket files.
  // Reserve time for an idle checkpoint ahead of Slurm expiry, capped at half the allocation.
  slurmCheckpointLeadMs: 120000,
  checkpointAutoBytes: 512 * 1024 * 1024, checkpointAutoObjectBytes: 256 * 1024 * 1024, checkpointManualBytes: 4 * 1024 * 1024 * 1024, checkpointManualObjectBytes: 2 * 1024 * 1024 * 1024,
  checkpointAutoTimeoutMs: 10000, checkpointManualTimeoutMs: 60000, checkpointRestoreTimeoutMs: 30000, idleDetachMs: defaultIdleDetachMs };
export type KernelLimits = typeof kernelLimits;
