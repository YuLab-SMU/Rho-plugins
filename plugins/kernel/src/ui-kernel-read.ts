import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useMemo, useRef, useState } from 'react';
import { call, refused, agentName, agentNames, clock, type UiClient, type UiSnapshot, type KernelOutputs } from './ui-base.js';
import { cellRelations, type CellRelations } from './lineage.js';

export type Read = KernelOutputs['kernel.read'];
export type Cell = Read['cells'][number];
export type Session = Read['sessions'][number];
export type Checkpoint = NonNullable<Read['checkpoints']>[number];
export type Language = Cell['language'];
export const languages: Language[] = ['r', 'python'];
export const languageName: Record<Language, string> = { r: 'R', python: 'Python' };
// A Notebook view at least wideViewPx shows the sessions beside the cells; narrower than tightViewPx
// switches cells into a dedicated compact summary card that guides detailed reading/editing to a
// pop-out code workbench or maximized pane.
export const notebookViewLimits = { cells: 500, codeLines: 14, tightCodeLines: 5, outputLines: 12, railPlots: 12, cachedPlots: 64, wideViewPx: 840, tightViewPx: 400, helpCodeChars: 2400, helpOutputChars: 2000 };
export const me = 'browser:local';
export const failure = (error: unknown) => error instanceof Error ? error.message : uiText("The live session could not be reached.");
export const at = (iso: string) => clock(Date.parse(iso));

export interface Author { name: string; conversationId?: string; title?: string }
export function useAuthors(snapshot: UiSnapshot) {
  return useMemo(() => {
    const byPrincipal = new Map<string, Author>();
    for (const c of snapshot.conversations ?? []) if (c.principal) byPrincipal.set(c.principal, { name: agentName(c.client), conversationId: c.conversationId, title: c.title ?? undefined });
    const names = agentNames(snapshot);
    return (by: string): Author => by === me ? { name: uiText("You") } : byPrincipal.get(by) ?? { name: names.get(by) ?? uiText("An Agent") };
  }, [snapshot.conversations, snapshot.agents]);
}

// Views of one page read the sessions together: a read already on its way is shared,
// and the latest resolved snapshot stays warm per client/project so newly mounted views
// render immediately without flashing a loading state while refreshing in the background.
type Pending = { cursor: number; result: Promise<Read> };
const reading = new WeakMap<UiClient, Map<string, Pending>>();
const resolvedReads = new WeakMap<UiClient, Map<string, Read>>();

export function cachedRead(client: UiClient, projectId: string): Read | null {
  return resolvedReads.get(client)?.get(projectId) ?? null;
}

export function readSessions(client: UiClient, projectId: string, cursor: number) {
  const mine = reading.get(client) ?? new Map<string, Pending>();
  reading.set(client, mine);
  const pending = mine.get(projectId);
  if (pending?.cursor === cursor) return pending.result;
  const result = call(client, 'kernel.read', { projectId, limit: notebookViewLimits.cells });
  mine.set(projectId, { cursor, result });
  const active = () => mine.get(projectId)?.result === result;
  result.then(value => {
    if (!active()) return;
    mine.delete(projectId);
    const cache = resolvedReads.get(client) ?? new Map<string, Read>();
    resolvedReads.set(client, cache);
    cache.delete(projectId);
    cache.set(projectId, value);
    while (cache.size > 8) cache.delete(cache.keys().next().value!);
  }, () => { if (active()) mine.delete(projectId); });
  return result;
}

export function useKernel(client: UiClient, projectId: string, cursor: number) {
  const request = useMemo(() => ({ client, projectId, cursor }), [client, projectId, cursor]);
  const active = useRef<typeof request | null>(null);
  const warm = () => ({ request, read: cachedRead(client, projectId), off: false, problem: '' });
  const [state, setState] = useState(warm);
  const again = async () => {
    if (active.current !== request) return;
    try {
      const read = await readSessions(client, projectId, cursor);
      if (active.current === request) setState({ request, read, off: false, problem: '' });
    } catch (error) {
      if (active.current === request) setState({ ...warm(), off: refused(error), problem: failure(error) });
    }
  };
  useEffect(() => {
    active.current = request;
    void again();
    return () => { active.current = null; };
  }, [request]);
  const { read, off, problem } = state.request === request ? state : warm();
  return { read, off, problem, again };
}

// Plots are read once each and kept for this page; the oldest leave first.
const plots = new WeakMap<UiClient, Map<string, Promise<string>>>();
const images = new WeakMap<UiClient, Map<string, string>>();
export function usePlot(client: UiClient, projectId: string, cellId: string, plot: number) {
  const key = JSON.stringify([projectId, cellId, plot]);
  const plotCache = plots.get(client) ?? new Map<string, Promise<string>>();
  const resolvedPlots = images.get(client) ?? new Map<string, string>();
  plots.set(client, plotCache);
  images.set(client, resolvedPlots);
  const [image, setImage] = useState(() => ({ client, key, src: resolvedPlots.get(key) ?? null as string | null }));
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let live = true;
    const setSrc = (src: string | null) => setImage({ client, key, src });
    const warm = resolvedPlots.get(key) ?? null;
    if (warm) { setSrc(warm); setProblem(''); return; }
    setSrc(null); setProblem('');
    let pending = plotCache.get(key);
    if (!pending) {
      pending = call(client, 'kernel.plot', { projectId, cellId, plot }).then(value => {
        const dataUrl = `data:${value.mediaType};base64,${value.data}`;
        resolvedPlots.delete(key);
        resolvedPlots.set(key, dataUrl);
        while (resolvedPlots.size > notebookViewLimits.cachedPlots) resolvedPlots.delete(resolvedPlots.keys().next().value!);
        return dataUrl;
      });
      plotCache.set(key, pending); pending.catch(() => plotCache.delete(key));
      while (plotCache.size > notebookViewLimits.cachedPlots) plotCache.delete(plotCache.keys().next().value!);
    }
    pending.then(value => { if (live) setSrc(value); }, error => { if (live) setProblem(failure(error)); });
    return () => { live = false; };
  }, [client, projectId, cellId, plot, key]);
  return image.client === client && image.key === key ? { src: image.src, problem } : { src: null, problem: '' };
}

// The cells that produced a session's current values, following any checkpoint chain it restored.
export function sessionChainCells(cells: readonly Cell[], sessions: readonly Session[] | undefined, sessionId: string | undefined): Cell[] {
  if (!sessionId) return [];
  const byId = new Map((sessions ?? []).map(s => [s.sessionId, s]));
  const chain: Array<{ sessionId: string; untilCellId: string | null }> = [{ sessionId, untilCellId: null }];
  const seen = new Set<string>([sessionId]);
  let cur = byId.get(sessionId);
  while (cur?.restoredFrom?.sessionId && !seen.has(cur.restoredFrom.sessionId)) {
    seen.add(cur.restoredFrom.sessionId);
    chain.unshift({ sessionId: cur.restoredFrom.sessionId, untilCellId: cur.restoredFrom.afterCellId ?? null });
    cur = byId.get(cur.restoredFrom.sessionId);
  }
  const out: Cell[] = [];
  for (const step of chain) {
    const own = cells.filter(c => c.sessionId === step.sessionId);
    const cut = step.untilCellId ? own.findIndex(c => c.cellId === step.untilCellId) : -1;
    out.push(...(cut >= 0 ? own.slice(0, cut + 1) : own));
  }
  return out;
}

// What each session's cells read from each other, by session (including values restored from an earlier session's checkpoint).
export function useRelations(cells: Cell[], sessions?: readonly Session[]) {
  return useMemo(() => {
    const sessionIds = new Set<string>([...cells.map(c => c.sessionId), ...(sessions ?? []).map(s => s.sessionId)]);
    const out = new Map<string, CellRelations>(), all: CellRelations = { reads: new Map(), readers: new Map(), maker: new Map() };
    for (const id of sessionIds) {
      const list = sessionChainCells(cells, sessions, id);
      if (!list.length) continue;
      const r = cellRelations(list.map(c => ({ ...c, plots: 0 })));
      out.set(id, r);
      for (const [k, v] of r.reads) if (cells.some(c => c.cellId === k && c.sessionId === id)) all.reads.set(k, v);
      for (const [k, v] of r.readers) all.readers.set(k, v);
    }
    return { bySession: out, all };
  }, [cells, sessions]);
}

// How a session ended, as its marks say it.
export function endedHow(session: Session, who: (by: string) => Author, checkpoint?: Checkpoint) {
  if (session.ending === 'not-started') return uiText("it did not start");
  if (session.ending === 'disconnected') return uiText("the connection to {0} was lost. Its values are out of reach", session.place?.label ?? uiText("its server"));
  const how = session.ending === 'stopped' ? uiText("stopped by {0}", session.stop ? (who(session.stop.by).name === 'You' ? uiText("you") : who(session.stop.by).name) : uiText("request"))
    : session.ending === 'rho-closed' ? uiText("Rho closed") : uiText("its process ended");
  if (checkpoint && checkpoint.sessionId === session.sessionId && checkpoint.autoRestore && (checkpoint.variables.length + checkpoint.variablesOmitted) > 0) {
    const total = checkpoint.variables.length + checkpoint.variablesOmitted;
    return uiText("{0}. {1} {2} saved in checkpoint at {3}{4}", how, total, total === 1 ? uiText("value") : uiText("values"), at(checkpoint.createdAt), checkpoint.skipped.length ? uiText(", {0} skipped", checkpoint.skipped.length) : '');
  }
  return how + uiText(". Values defined before this are gone");
}

// The newest session of each language of one notebook (null: the project's own).
export function latestSessions(read: Read | null, notebook: string | null = null) {
  const out: Partial<Record<Language, Session>> = {};
  for (const s of read?.sessions ?? []) if ((s.notebook ?? null) === notebook && (!out[s.language] || s.startedAt > out[s.language]!.startedAt)) out[s.language] = s;
  return out;
}

// Active saved checkpoints of one notebook (null: the project's own), by language.
export function latestCheckpoints(read: Read | null, notebook: string | null = null, use?: Partial<Record<Language, string>>, inactive = false) {
  const out: Partial<Record<Language, Checkpoint>> = {};
  for (const c of read?.checkpoints ?? []) {
    if (use && (c.place?.placeId ?? 'local') !== (use[c.language] ?? 'local')) continue;
    if ((c.notebook ?? null) === notebook && (c.autoRestore || inactive)) {
      if (!out[c.language] || c.createdAt > out[c.language]!.createdAt) out[c.language] = c;
    }
  }
  return out;
}

export type NotebookNames = Readonly<Record<string, string>>;
