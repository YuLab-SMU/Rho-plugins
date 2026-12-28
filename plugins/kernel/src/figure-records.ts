import * as fs from 'node:fs/promises';
import path from 'node:path';
import { requireThat } from '@rho-workspace/plugin-contracts';
import type { CellRecord, InspectedFigureEntry, Output, SavedFigure } from './kernel-types.js';

// Reading retained figures can consult a cold record or the live cell list.
// Neither path needs to start a session or enqueue a cell.
export interface FigureSource {
  observedCells(): Promise<readonly CellRecord[]>;
  liveCells(): readonly CellRecord[];
  plots(): Promise<string>;
  inspected(): Promise<InspectedFigureEntry[]>;
  readonly maxFigureBytes: number;
}

export type FigureFilter = { sha256?: string; path?: string; page?: number; cellId?: string; savedNumber?: number };

function cellInfo(cell: CellRecord) {
  const { cellId, number, by, purpose, code, language, endedAt, sessionId } = cell;
  return { cellId, number, by, purpose, code, language, endedAt, sessionId };
}

function plotOf(cells: readonly CellRecord[], cellId: string, plot: number) {
  const cell = cells.find(c => c.cellId === cellId);
  requireThat(cell, 'not_found', 'This cell is not in the session record.');
  const output = cell.outputs.find(o => o.kind === 'plot' && o.plot === plot) as Extract<Output, { kind: 'plot' }> | undefined;
  requireThat(output, 'not_found', 'This cell kept no such plot.');
  return { cell, output };
}

async function readSaved(
  source: Pick<FigureSource, 'plots' | 'maxFigureBytes'>, cell: CellRecord, saved: SavedFigure, plotsDir?: string,
) {
  requireThat(saved.figure, 'not_found', saved.figureProblem ?? 'This saved file has no figure record.', { saved: true });
  const file = path.join(plotsDir ?? await source.plots(), `${cell.cellId}-s${saved.number}.figure.json`);
  const stat = await fs.stat(file).catch(() => null);
  requireThat(stat && stat.size <= source.maxFigureBytes, 'not_found', 'The figure record is no longer kept.', { saved: true });
  return fs.readFile(file);
}

export async function plot(source: Pick<FigureSource, 'observedCells' | 'plots'>, cellId: string, plot: number) {
  const { output } = plotOf(await source.observedCells(), cellId, plot);
  const data = await fs.readFile(path.join(await source.plots(), `${cellId}-${plot}.png`));
  return { mediaType: 'image/png' as const, data: data.toString('base64'), width: output.width, height: output.height };
}

// The figure record an extension kept for a plot, as it wrote it; the figures plugin reads it.
export async function figureRecord(source: Pick<FigureSource, 'observedCells' | 'plots' | 'maxFigureBytes'>, cellId: string, plot: number) {
  const { cell, output } = plotOf(await source.observedCells(), cellId, plot);
  requireThat(output.figure, 'not_found', output.figureProblem ?? 'This plot is a picture only: nothing described what it draws.');
  const file = path.join(await source.plots(), `${cellId}-${plot}.figure.json`);
  const stat = await fs.stat(file).catch(() => null);
  requireThat(stat && stat.size <= source.maxFigureBytes, 'not_found', 'The figure record is no longer kept.');
  return { cell: cellInfo(cell), output: structuredClone(output), bytes: await fs.readFile(file) };
}

// Return every retained saved-figure occurrence matching the optional filter, newest first,
// without collapsing distinct cells that wrote byte-identical files to the same path.
export async function savedFigureMatches(source: Omit<FigureSource, 'liveCells'>, filter: FigureFilter = {}) {
  const cells = await source.observedCells();
  const plotsDir = await source.plots();
  const out: Array<{
    cell: Omit<ReturnType<typeof cellInfo>, 'language'> & { language: string };
    output: SavedFigure & { origin?: 'inspect'; expression?: string };
    readBytes(): Promise<Uint8Array>;
  }> = [];
  for (const cell of [...cells].reverse()) {
    if (filter.cellId !== undefined && cell.cellId !== filter.cellId) continue;
    for (const saved of [...(cell.saved ?? [])].reverse()) {
      if (filter.sha256 !== undefined && saved.sha256 !== filter.sha256) continue;
      if (filter.path !== undefined && saved.path !== filter.path) continue;
      if (filter.page !== undefined && (saved.page ?? 1) !== filter.page) continue;
      if (filter.savedNumber !== undefined && saved.number !== filter.savedNumber) continue;
      out.push({
        cell: cellInfo(cell),
        output: structuredClone(saved),
        readBytes: () => readSaved(source, cell, saved, plotsDir),
      });
    }
  }
  if ((filter.page ?? 1) === 1 && filter.savedNumber === undefined && filter.path === undefined) {
    const inspectedList = await source.inspected();
    for (const inspected of inspectedList) {
      if (filter.sha256 !== undefined && inspected.sha256 !== filter.sha256) continue;
      const lastCell = [...cells].reverse().find(c => c.sessionId === inspected.sessionId && (inspected.afterCell === 0 || c.number <= inspected.afterCell));
      const syntheticCellId = lastCell?.cellId ?? ('k-' + inspected.sha256.slice(0, 16));
      if (filter.cellId !== undefined && syntheticCellId !== filter.cellId) continue;
      const file = path.join(plotsDir, `inspected-${inspected.sha256.slice(0, 32)}.figure.json`);
      const stat = await fs.stat(file).catch(() => null);
      if (!stat || stat.size > source.maxFigureBytes) continue;
      out.push({
        cell: { cellId: syntheticCellId, number: inspected.afterCell, by: lastCell?.by ?? 'browser:local', purpose: `Inspect ${inspected.expression}`, code: lastCell?.code ?? inspected.expression, language: inspected.language, endedAt: inspected.at, sessionId: inspected.sessionId },
        output: { number: 0, bytes: 0, path: `${inspected.language === 'python' ? 'Python' : 'R'} object ${inspected.expression}`, sha256: inspected.sha256, origin: 'inspect', expression: inspected.expression, figure: { describer: inspected.describer ?? 'ggplot', marks: inspected.marks ?? 0, bound: inspected.bound ?? 0, kind: 'plot', layers: 1, geoms: [], file: `inspected-${inspected.sha256.slice(0, 32)}.figure.json` } } as SavedFigure & { origin: 'inspect'; expression: string },
        readBytes: async () => fs.readFile(file),
      });
    }
  }
  return out;
}

export async function listPlotCandidates(source: Pick<FigureSource, 'observedCells'>) {
  const cells = await source.observedCells();
  const out: Array<{ cellId: string; plot: number }> = [];
  for (const cell of [...cells].reverse()) {
    for (const output of [...cell.outputs].reverse()) {
      if (output.kind === 'plot' && output.figure) out.push({ cellId: cell.cellId, plot: output.plot });
    }
  }
  return out;
}

// Identical rendered bytes may have different row bindings. Keep the latest
// occurrence per path, loading another record only when the caller names it.
export async function savedFigure(source: FigureSource, sha256: string, page = 1) {
  const cells = await source.observedCells();
  let problem: string | undefined;
  const matches = new Map<string, { cell: CellRecord; saved: SavedFigure }>();
  for (const cell of [...cells].reverse()) for (const saved of [...(cell.saved ?? [])].reverse()) {
    if (saved.sha256 === sha256 && (saved.page ?? 1) === page && !matches.has(saved.path)) matches.set(saved.path, { cell, saved });
  }
  const read = async (filePath: string) => {
    const match = matches.get(filePath);
    requireThat(match, 'not_found', 'Multiple files have these bytes. Name the original saved figure path.');
    const { cell, saved } = match;
    const bytes = await readSaved(source, cell, saved);
    return { cell: cellInfo(cell), output: structuredClone(saved), bytes };
  };
  const newest = matches.keys().next().value;
  if (matches.size > 1) return { byPath: read };
  if (newest !== undefined) return read(newest);
  requireThat(page === 1, 'not_found', 'No figure record is kept for this page.');
  // Also resolve plot variables described during kernel.inspect (cached under inspected-*.figure.json)
  // so Variables -> ObjectView supports interactive hover, brushing, Table linking and Agent selection.
  const inspectedList = await source.inspected();
  const inspected = inspectedList.find(e => e.sha256 === sha256);
  if (inspected) {
    const file = path.join(await source.plots(), `inspected-${sha256.slice(0, 32)}.figure.json`);
    const stat = await fs.stat(file).catch(() => null);
    if (stat && stat.size <= source.maxFigureBytes) {
      const lastCell = [...source.liveCells()].reverse().find(c => c.sessionId === inspected.sessionId && (inspected.afterCell === 0 || c.number <= inspected.afterCell));
      return {
        cell: { cellId: lastCell?.cellId ?? ('k-' + sha256.slice(0, 16)), number: inspected.afterCell, by: lastCell?.by ?? 'browser:local', purpose: `Inspect ${inspected.expression}`, code: lastCell?.code ?? inspected.expression, language: inspected.language, endedAt: inspected.at, sessionId: inspected.sessionId },
        output: { path: `${inspected.language === 'python' ? 'Python' : 'R'} object ${inspected.expression}`, sha256, figure: { describer: inspected.describer ?? 'ggplot', marks: inspected.marks ?? 0, bound: inspected.bound ?? 0 } },
        bytes: await fs.readFile(file),
      };
    }
    problem ??= 'The inspected figure record is no longer kept.';
  }
  // A file a cell saved but could not describe says why; one no cell saved is simply a picture.
  requireThat(false, 'not_found', problem ?? 'No Notebook cell saved a figure as this file with these bytes: it is a picture only.', problem ? { saved: true } : {});
  throw new Error('unreachable');
}
