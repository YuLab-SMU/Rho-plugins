import { useSyncExternalStore } from 'react';

// What one view of the sessions asks another to show: a cell, for the Notebook that lists it to
// scroll to, and a plot, for the Plots view to bring forward. A view on the page takes it at once;
// one opened for it, or another page's Notebook, takes it once it has read the sessions. Each ask
// is taken once, by the first view shown that holds it.
type ViewTarget = { projectId: string; viewId: string };
let asked: { cellId: string; at: number; target?: ViewTarget } | null = null;
let plot: { cellId: string; plot: number; at: number; target?: ViewTarget } | null = null;
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const askCell = (cellId: string, target?: ViewTarget) => { asked = { cellId, at: Date.now(), target }; changed(); };
export function takeCell(has: (cellId: string) => boolean, projectId?: string, viewId?: string) {
  if (!asked || (asked.target && (asked.target.projectId !== projectId || asked.target.viewId !== viewId)) || !has(asked.cellId)) return null;
  const cellId = asked.cellId; asked = null;
  return cellId;
}
export const useAskedCell = () => useSyncExternalStore(subscribe, () => asked);

export const askPlot = (cellId: string, number: number, target?: ViewTarget) => { plot = { cellId, plot: number, at: Date.now(), target }; changed(); };
export function takePlot(has: (cellId: string, plot: number) => boolean, projectId?: string, viewId?: string) {
  if (!plot) return null;
  if (plot.target ? plot.target.projectId !== projectId || plot.target.viewId !== viewId : !has(plot.cellId, plot.plot)) return null;
  const taken = plot; plot = null;
  return taken;
}
export const useAskedPlot = () => useSyncExternalStore(subscribe, () => plot);

// The notebook whose sessions the Variables, Plots and Data flow views show: the one the person last
// worked in on this page, as RStudio's environment pane follows the active session (null: the
// project's own sessions, where an Agent's cells run unless it names a notebook). A Notebook says
// so when it is shown, pressed or runs a cell; the views can choose another. Until one is chosen,
// the first Notebook drawn is the one shown.
let shownNotebook: string | null = null, chosen = false;
export const showNotebook = (notebook: string | null) => { chosen = true; if (shownNotebook !== notebook) { shownNotebook = notebook; changed(); } };
export const firstNotebook = (notebook: string | null) => { if (!chosen) { chosen = true; if (shownNotebook !== notebook) { shownNotebook = notebook; changed(); } } };
export const useShownNotebook = () => useSyncExternalStore(subscribe, () => shownNotebook);
