import { presentationText, uiLocale, uiText } from '@rho-workspace/plugin-contracts/ui-language';
// The browser entry: a plot whose marks are bound to their rows. Pointing at a mark reads its
// row; a click selects it (Shift or ⌘/Ctrl adds), a drag selects the marks it crosses, Esc clears.
// The selected rows show below the plot, and Ask carries them to the Agent. Marks an Agent pointed
// to show with its note. The page that shows a figure supplies the client and, optionally, how to
// name a principal and what Ask does.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { elementMarks, findMarksForKeys, markName, markRow, marksEntityMembership, parseMark, parseRecord, svgNamespace, svgSource, type Cell, type FigureRecord, type MarkRow } from './record.js';
import { ensureFigureStyles } from './ui-styles.js';

export interface UiClient { call(method: string, input: any, signal?: AbortSignal): Promise<any> }
export interface FigureSelection { selectionId: string; revision?: string; occurrenceId?: string; page?: number; by: string; at: string; note: string; count: number; layers: Array<{ layer: number; geom: string; marks: number }>; marks?: string[] }
// A figure saved to a project file, named by the SHA-256 of the bytes shown, with the file's path
// where the page knows it (else the path the cell saved it at is used), and an optional pinned revision.
export interface FigureFile { page?: number; path?: string; sha256: string; revision?: string }
// What Ask hands the page: the kept selection, named so a message can carry it, with the pinned
// figure revision alongside the figure locator.
export interface FigureAsk { selectionId: string; revision?: string; occurrenceId?: string; cellId?: string; plot?: number; file?: FigureFile; count: number; label: string }
export interface FigurePinNote {
  figure: { revision?: string; occurrenceId?: string; cellId?: string; plot?: number; path?: string; sha256?: string; page?: number };
  layer?: number;
  marks: string[];
  entities?: { keyColumn: string; values: string[] };
  label: string;
}
export interface FigureTableColumn { name: string; type: 'string' | 'number' | 'boolean' }
export interface FigureTableRow { __id: string; __marks: string[]; [column: string]: unknown }
export interface FigureTableDataset {
  figureKey: string;
  revision?: string;
  occurrenceId?: string;
  ref: { revision?: string; cellId?: string; plot?: number; path?: string; sha256?: string; page?: number };
  label: string;
  origin: string;
  layer: number;
  keyColumn: string | null;
  sourceBinding?: {
    source: string;
    resource?: { id: string; version: string };
    namespace?: string;
    keyColumn: string | null;
  };
  selectedKeys?: string[];
  columns: FigureTableColumn[];
  rows: FigureTableRow[];
  selectedMarks: ReadonlySet<string>;
  selection: { count: number; summary: string; isAgent: boolean; who?: string; note?: string } | null;
  selectMarks: (marks: string[]) => void;
  selectByRows: (rows: ReadonlyArray<Record<string, unknown>>) => number;
  selectByEntityKeys?: (query: { resource?: { id: string; version: string }; namespace?: string; keyColumn?: string; keys: readonly string[] }) => number;
  ask?: () => void;
  clear: () => void;
}
export interface FigureProps {
  client: UiClient; projectId: string;
  // Server-issued immutable figure revision when already known, or a Notebook cell plot / saved file locator.
  revision?: string; cellId?: string; plot?: number; file?: FigureFile;
  // The picture's size in device pixels (drawn at twice the size it is shown at); a saved file's
  // figure takes the width it is given unless told.
  width?: number; height?: number; label: string;
  // A short name for the plot where Ask mentions it: "R cell 4, plot 1".
  name?: string;
  // Fill the view instead of the figure's own width.
  fit?: boolean;
  // Shown while the record is read and when it cannot be.
  fallback?: ReactNode;
  // The page's event cursor: a new one rereads the marks people and Agents pointed to.
  cursor?: number;
  author?: (by: string) => { name: string; mine: boolean };
  onAsk?: (ask: FigureAsk) => void;
  // Pin a persistent collaborative sticky note anchored directly to the selected SVG marks.
  onPinNote?: (target: FigurePinNote) => void;
  onMarkSurface?: (surface: { svg: SVGSVGElement; elements: ReadonlyArray<{ el: Element; marks: string[] }> } | null) => void;
  onResolved?: (meta: { revision: string; occurrenceId?: string; page?: number; pages?: number; cellId?: string; sha256?: string; path?: string }) => void;
  renderPinAction?: (pin: () => void) => ReactNode;
  // External focus trigger (e.g. clicking a figure sticky note) that highlights marks and links to TableView.
  focusNote?: { marks: string[]; seq: number } | null;
  // Host table linkage: when provided, the figure delegates row inspection to the real Table
  // component instead of rendering an embedded HTML table under the plot.
  onPublish?: (dataset: FigureTableDataset | null) => void;
  onOpenTable?: (dataset: FigureTableDataset) => void;
  linkedTableOpen?: boolean;
  /** The layer saved with an open table, used only before a new selection. */
  linkedTableLayer?: number;
}
export const figureViewLimits = { tableRows: 50, tableColumns: 8, tipColumns: 6, brushPx: 4, cachedRecords: 12, maxSelectionMarks: 5000 };

interface Loaded { revision: string; occurrenceId?: string; page?: number; pages?: number; cellId?: string; path?: string; sha256?: string; record: FigureRecord; selections: FigureSelection[]; svg: SVGSVGElement }
type ResolvedView = { revision: string; occurrenceId?: string; page?: number; pages?: number; cellId?: string; path?: string; sha256?: string; record: FigureRecord; selections: FigureSelection[] };
const records = new Map<string, Promise<ResolvedView>>();
const resolvedByRevision = new Map<string, ResolvedView>();
type Ref = { revision?: string; page?: number; cellId?: string; plot?: number; path?: string; sha256?: string };
const refOf = (revision?: string, cellId?: string, plot?: number, file?: FigureFile): Ref => {
  const rev = revision ?? file?.revision;
  if (file) return { ...(rev ? { revision: rev } : {}), ...(cellId ? { cellId } : {}), path: file.path, sha256: file.sha256, ...(file.page !== undefined ? { page: file.page } : {}) };
  return { ...(rev ? { revision: rev } : {}), cellId, plot };
};
const refKey = (ref: Ref) => ref.revision
  ? 'rev:' + ref.revision
  : ref.sha256
    ? 'file:' + ref.sha256 + ':' + (ref.path ?? '') + (ref.cellId ? ':cell:' + ref.cellId : '') + (ref.page ? ':page:' + ref.page : '')
    : `${ref.cellId}:${ref.plot}`;
// Only pinned revisions and immutable inline cell plots can be served synchronously from cache;
// mutable file locators resolve once on mount so identical-byte runs never reuse an older figure.
const isImmutableLocator = (ref: Ref) => Boolean(ref.revision || (ref.cellId && ref.plot !== undefined));
function cacheResolved(projectId: string, resolved: ResolvedView, immutableKey?: string) {
  const revKey = projectId + ':rev:' + resolved.revision;
  resolvedByRevision.delete(revKey);
  resolvedByRevision.set(revKey, resolved);
  if (immutableKey && immutableKey !== revKey) {
    resolvedByRevision.delete(immutableKey);
    resolvedByRevision.set(immutableKey, resolved);
  }
  while (resolvedByRevision.size > figureViewLimits.cachedRecords * 2) {
    resolvedByRevision.delete(resolvedByRevision.keys().next().value!);
  }
}
function readView(client: UiClient, projectId: string, ref: Ref) {
  const immutable = isImmutableLocator(ref);
  const key = projectId + ':' + refKey(ref);
  if (immutable) {
    const existing = records.get(key);
    if (existing) return existing;
  }
  const pending = client.call('figure.read', { projectId, ...ref, form: 'view' }).then(v => {
    const fig = (v.figure ?? {}) as { revision?: string; occurrenceId?: string; page?: number; pages?: number; cellId?: string; path?: string; sha256?: string };
    const resolved: ResolvedView = {
      revision: fig.revision ?? ref.revision ?? refKey(ref),
      occurrenceId: fig.occurrenceId,
      page: fig.page ?? ref.page,
      pages: fig.pages,
      cellId: fig.cellId ?? ref.cellId,
      path: fig.path ?? ref.path,
      sha256: fig.sha256 ?? ref.sha256,
      record: parseRecord(JSON.stringify(v.record)),
      selections: v.selections ?? [],
    };
    cacheResolved(projectId, resolved, immutable ? key : undefined);
    return resolved;
  });
  if (immutable) {
    records.set(key, pending);
    pending.catch(() => records.delete(key));
    while (records.size > figureViewLimits.cachedRecords) records.delete(records.keys().next().value!);
  }
  return pending;
}

// The R device's SVG, as elements this page can hold: no scripts, handlers or outside links.
function svgElement(text: string): SVGSVGElement {
  const doc = new DOMParser().parseFromString(svgSource(text), 'image/svg+xml');
  const svg = doc.documentElement;
  if (svg.localName !== 'svg' || svg.namespaceURI !== svgNamespace || doc.querySelector('parsererror')) throw new Error(uiText("The figure's picture could not be read."));
  doc.querySelectorAll('script, foreignObject').forEach(e => e.remove());
  doc.querySelectorAll('*').forEach(e => {
    for (const a of [...e.attributes]) {
      if (/^on/i.test(a.name)) e.removeAttribute(a.name);
      if (/href$/i.test(a.name) && !/^(#|data:image\/)/.test(a.value)) e.removeAttribute(a.name);
    }
  });
  svg.removeAttribute('width'); svg.removeAttribute('height');
  svg.setAttribute('role', 'img');
  return document.importNode(svg, true) as unknown as SVGSVGElement;
}

const fmt = (v: Cell): string => {
  if (v === null || v === undefined) return 'NA';
  if (typeof v === 'number') { const a = Math.abs(v); return a !== 0 && (a >= 1e5 || a < 1e-3) ? v.toExponential(2) : Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(4))); }
  return String(v);
};
// The source columns a layer's mapping names, in mapping order: what a reader looks for first.
function mappedColumns(record: FigureRecord, layer: number, columns: string[]) {
  const mapping = Object.values(record.figure.layers[layer]?.mapping ?? {});
  return columns.filter(c => mapping.some(expr => new RegExp(`(^|[^A-Za-z0-9_.])${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_.])`).test(expr)));
}
function rowFields(record: FigureRecord, row: MarkRow, max: number): Array<[string, Cell]> {
  if (row.values) {
    // Columns a package adds for its own drawing (.ggtangle_id) are left to the Agent. A value the
    // layer maps that its row does not hold (a heatmap cell's column and value) follows the key.
    const names = Object.keys(row.values).filter(n => n === '.rownames' || !n.startsWith('.')), first = mappedColumns(record, row.layer, names);
    const own = Object.values(record.figure.layers[row.layer]?.mapping ?? {}).filter(n => n in row.built && !(n in row.values!) && row.built[n] !== row.key?.value);
    // A row's other names (a gene symbol beside its Ensembl key) follow the mapped columns, before the
    // rest of its numbers.
    const textual = new Set(record.sources.find(s => s.id === row.source)?.columns.filter(c => c.type === 'text').map(c => c.name) ?? []);
    const order = [...(row.key ? [row.key.column] : []), ...first, ...names.filter(n => textual.has(n)), ...names].filter((n, i, a) => a.indexOf(n) === i);
    const held = (n: string): [string, Cell] => [n === '.rownames' ? 'row' : n, row.values![n] ?? null];
    return [...order.slice(0, row.key ? 1 : 0).map(held), ...own.map((n): [string, Cell] => [n, row.built[n] ?? null]), ...order.slice(row.key ? 1 : 0).map(held)].slice(0, max);
  }
  const preferred = ['label', 'x', 'y', 'count', 'density', 'ymin', 'lower', 'middle', 'upper', 'ymax', 'xmin', 'xmax', 'fill', 'colour'];
  const names = Object.keys(row.built).sort((a, b) => (preferred.indexOf(a) + 1 || 99) - (preferred.indexOf(b) + 1 || 99));
  return names.slice(0, max).map(n => [n, row.built[n] ?? null]);
}
// A mark is titled by its row's key (a gene, a barcode; a number key with its column's name), else
// by its label; a row with neither is told by its fields alone.
const title = (row: MarkRow) => row.key ? (typeof row.key.value === 'number' ? `${row.key.column} ${fmt(row.key.value)}` : fmt(row.key.value))
  : row.built.label !== undefined && row.built.label !== null ? fmt(row.built.label) : null;
const tileGeom = /^(heatmap|tile|raster|image)$/i;
const plural = (n: number, word: string) => `${n} ${presentationText(word)}${uiLocale() === 'zh-CN' || n === 1 ? '' : /(s|x|sh|ch)$/.test(word) ? 'es' : 's'}`;
const markWord = (geom: string) => /text|label|repel/i.test(geom) ? 'label' : /point|circle/i.test(geom) ? 'point' : /heatmap|cell/i.test(geom) ? 'cell' : /bar|col|histogram|rect|tile/i.test(geom) ? 'bar' : /box/i.test(geom) ? 'box' : /line|path|smooth|step/i.test(geom) ? 'line' : /violin|density|area|ribbon|polygon/i.test(geom) ? 'shape' : 'mark';

// Deduplicate binding problems and layer notes (preserving first-seen order and counting
// repeated identical diagnostics from legacy saved records so they never flood the hint bar).
export function dedupeFigureNotes(problems: readonly string[], layers: readonly { notes?: readonly string[] }[]): string[] {
  const problemCounts = new Map<string, number>();
  for (const raw of problems) {
    const text = raw.trim();
    if (!text) continue;
    problemCounts.set(text, (problemCounts.get(text) ?? 0) + 1);
  }
  const out = [...problemCounts.entries()].map(([text, count]) => (count > 1 ? `${text} (×${count})` : text));
  const seen = new Set(problemCounts.keys());
  for (const layer of layers) {
    for (const raw of layer.notes ?? []) {
      const text = raw.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

// Selected marks by layer, largest first. Layers that draw the same keyed rows (every point, a
// highlighted subset, its labels) are one group: told once, by the first layer's word, with its
// rows listed once and the other layers named.
interface MarkGroup { layer: number; rows: MarkRow[]; also: number[]; keys: string | null }
function groupsOf(record: FigureRecord, marks: string[]): MarkGroup[] {
  const byLayer = new Map<number, MarkRow[]>();
  for (const m of marks) { const r = markRow(record, parseMark(m)!); if (r) byLayer.set(r.layer, [...(byLayer.get(r.layer) ?? []), r]); }
  const groups: MarkGroup[] = [];
  for (const [layer, rows] of [...byLayer].sort((a, b) => b[1].length - a[1].length)) {
    const keys = rows.every(r => r.key) ? rows.map(r => String(r.key!.value)).sort().join('\u0000') : null;
    const same = keys !== null && groups.find(g => g.keys === keys);
    if (same) same.also.push(layer); else groups.push({ layer, rows, also: [], keys });
  }
  return groups;
}
// Groups of different rows drawn the same way are counted together: "7 points", not "5 points, 2 points".
function groupsText(record: FigureRecord, groups: MarkGroup[]) {
  const counts = new Map<string, number>();
  for (const g of groups) { const word = markWord(record.figure.layers[g.layer]!.geom); counts.set(word, (counts.get(word) ?? 0) + g.rows.length); }
  return [...counts].map(([word, n]) => plural(n, word)).join(', ');
}

function columnKind(type?: string, sample?: Cell): FigureTableColumn['type'] {
  if (type === 'number' || type === 'integer') return 'number';
  if (type === 'logical') return 'boolean';
  if (typeof sample === 'number') return 'number';
  if (typeof sample === 'boolean') return 'boolean';
  return 'string';
}

// Builds the full structured table for a figure's active layer (all bound rows, deduplicated per
// underlying source row when multiple geoms share one source) so the real Table component can sort,
// filter, pin and bidirectionally brush every mark in the figure.
export function buildFigureTable(record: FigureRecord, preferredLayer?: number): {
  layer: number; origin: string; keyColumn: string | null; columns: FigureTableColumn[]; rows: FigureTableRow[];
} {
  const layerIndex = preferredLayer !== undefined && record.figure.layers[preferredLayer]
    ? preferredLayer
    : Math.max(0, record.figure.layers.findIndex(l => l.bound !== 'none'));
  const layer = record.figure.layers[layerIndex];
  if (!layer) return { layer: 0, origin: uiText("the plot's data"), keyColumn: null, columns: [], rows: [] };
  const origin = !layer.source && !layer.membershipSource && layer.geom === 'rect' ? uiText("rectangle coordinates")
    : (layer.source ?? layer.membershipSource) ? uiText("rows of {0}", (layer.source ?? layer.membershipSource) === 'data' ? uiText("the plot's data") : (layer.source ?? layer.membershipSource)!)
      : uiText("computed by {0}", layer.stat.toLowerCase());
  const sourceId = layer.source ?? layer.membershipSource ?? null;
  const source = sourceId ? record.sources.find(s => s.id === sourceId) : undefined;
  const sourceTypes = new Map(source?.columns.map(c => [c.name === '.rownames' ? 'row' : c.name, c.type] as const) ?? []);
  const builtTypes = new Map(record.marks[layerIndex]?.columns.map(c => [c.name, c.type] as const) ?? []);
  const total = layer.marks;
  const markRows: MarkRow[] = [];
  for (let i = 0; i < total; i++) {
    const r = markRow(record, { layer: layerIndex, mark: i });
    if (r) markRows.push(r);
  }
  if (!markRows.length) return { layer: layerIndex, origin, keyColumn: null, columns: [], rows: [] };
  const first = markRows[0]!;
  const baseFields = rowFields(record, first, 200).map(([name]) => name);
  const facets = [...new Set(markRows.flatMap(r => Object.keys(r.facets)))].filter(f => !baseFields.includes(f));
  const colNames = [...facets, ...baseFields];
  const keyColumn = first.key ? (first.key.column === '.rownames' ? 'row' : first.key.column) : null;
  const valueOf = (r: MarkRow, col: string): Cell => {
    if (facets.includes(col)) return r.facets[col] ?? null;
    const held = col === 'row' ? '.rownames' : col;
    if (r.values && held in r.values) return r.values[held] ?? null;
    return r.built[col] ?? null;
  };
  const columns: FigureTableColumn[] = colNames.map(name => {
    let sample: Cell = null;
    for (let i = 0; i < Math.min(markRows.length, 30); i++) {
      const v = valueOf(markRows[i]!, name);
      if (v !== null && v !== undefined) { sample = v; break; }
    }
    return { name, type: facets.includes(name) ? 'string' : columnKind(sourceTypes.get(name) ?? builtTypes.get(name), sample) };
  });
  // Group marks that share the same source row (or distinct mark when unbound) so one table row
  // controls all layers/marks representing that same observation.
  const sameSourceLayers = layer.source ? record.figure.layers.map((l, idx) => l.source === layer.source ? idx : -1).filter(idx => idx >= 0) : [layerIndex];
  const marksBySourceRow = new Map<number, string[]>();
  if (layer.source && sameSourceLayers.length > 1) {
    for (const lIdx of sameSourceLayers) {
      const rowArr = record.marks[lIdx]?.row;
      if (!rowArr) continue;
      for (let m = 0; m < rowArr.length; m++) {
        const sr = rowArr[m];
        if (sr === undefined) continue;
        const list = marksBySourceRow.get(sr);
        const id = `${lIdx}.${m}`;
        if (list) list.push(id); else marksBySourceRow.set(sr, [id]);
      }
    }
  }
  // When an aggregate layer has 1-to-many membership rows (e.g. a bar representing 24 trips),
  // expose the bound member rows in the linked Table so clicking a bar filters its exact entities.
  if (!layer.source && layer.membershipSource && source && record.marks[layerIndex]?.members?.some(m => Array.isArray(m) && m.length > 0)) {
    const cols: FigureTableColumn[] = source.columns
      .filter(c => c.name === '.rownames' || !c.name.startsWith('.'))
      .map(c => ({ name: c.name === '.rownames' ? 'row' : c.name, type: columnKind(c.type) }));
    const keyColumn = source.key ? (source.key === '.rownames' ? 'row' : source.key) : null;
    const memberArr = record.marks[layerIndex]!.members!;
    const marksBySourceRow = new Map<number, string[]>();
    for (let m = 0; m < memberArr.length; m++) {
      const grp = memberArr[m];
      if (!grp?.length) continue;
      const mk = `${layerIndex}.${m}`;
      for (const sr of grp) {
        const list = marksBySourceRow.get(sr);
        if (list) list.push(mk); else marksBySourceRow.set(sr, [mk]);
      }
    }
    const rows: FigureTableRow[] = [];
    for (let i = 0; i < source.index.length; i++) {
      const sr = source.index[i]!;
      const marks = marksBySourceRow.get(sr);
      if (!marks?.length) continue;
      const rowObj: FigureTableRow = { __id: `row:${source.id}:${sr}`, __marks: marks };
      for (const col of source.columns) {
        if (col.name !== '.rownames' && col.name.startsWith('.')) continue;
        rowObj[col.name === '.rownames' ? 'row' : col.name] = col.values[i] ?? null;
      }
      rows.push(rowObj);
    }
    return { layer: layerIndex, origin, keyColumn, columns: cols, rows };
  }
  const byRowId = new Map<string, FigureTableRow>();
  for (const r of markRows) {
    const id = r.row !== undefined ? `row:${r.source ?? ''}:${r.row}` : `mark:${r.mark}`;
    const existing = byRowId.get(id);
    if (existing) {
      if (!existing.__marks.includes(r.mark)) existing.__marks.push(r.mark);
      continue;
    }
    const allMarks = r.row !== undefined && marksBySourceRow.has(r.row) ? [...marksBySourceRow.get(r.row)!] : [r.mark];
    const rowObj: FigureTableRow = { __id: id, __marks: allMarks };
    for (const col of colNames) rowObj[col] = valueOf(r, col);
    byRowId.set(id, rowObj);
  }
  return { layer: layerIndex, origin, keyColumn, columns, rows: [...byRowId.values()] };
}

function matchMarksFromTableRows(rows: FigureTableRow[], columns: FigureTableColumn[], keyColumn: string | null, picked: ReadonlyArray<Record<string, unknown>>): string[] {
  if (!picked.length || !rows.length) return [];
  const figCols = new Set(columns.map(c => c.name));
  const sample = picked[0]!;
  const shared = Object.keys(sample).filter(k => figCols.has(k));
  if (!shared.length) return [];
  const useKey = keyColumn && shared.includes(keyColumn) ? keyColumn : null;
  if (!useKey && shared.length < 2) return [];
  const norm = (v: unknown) => v === null || v === undefined ? '\u0000' : typeof v === 'number' ? String(Number(v.toPrecision(8))) : String(v);
  const keys = new Set<string>();
  const cols = useKey ? [useKey] : shared;
  for (const p of picked) keys.add(cols.map(c => norm(p[c])).join('\u0001'));
  const matched: string[] = [];
  for (const r of rows) {
    const sig = cols.map(c => norm(r[c])).join('\u0001');
    if (keys.has(sig)) matched.push(...r.__marks);
  }
  return [...new Set(matched)];
}

export function SemanticFigure({ client, projectId, revision, cellId, plot, file, width = file ? undefined : 1008, label, name, fit, fallback, cursor, author, onAsk, onPinNote, renderPinAction, onMarkSurface, onResolved, focusNote, onPublish, onOpenTable, linkedTableOpen, linkedTableLayer }: FigureProps) {
  ensureFigureStyles();
  const ref = useMemo(() => refOf(revision, cellId, plot, file), [revision, cellId, plot, file?.path, file?.sha256, file?.page, file?.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  const key = refKey(ref);
  const fullKey = projectId + ':' + key;
  const cachedInit = (): Loaded | null => {
    if (!isImmutableLocator(ref)) return null;
    const warm = resolvedByRevision.get(fullKey);
    if (!warm) return null;
    try { return { ...warm, svg: svgElement(warm.record.svg) }; } catch { return null; }
  };
  const [loaded, setLoaded] = useState<Loaded | null>(cachedInit);
  const [problem, setProblem] = useState('');
  const [saveProblem, setSaveProblem] = useState('');
  const [fallbackOnly, setFallbackOnly] = useState(false);
  const [selections, setSelections] = useState<FigureSelection[]>(() => (isImmutableLocator(ref) ? resolvedByRevision.get(fullKey)?.selections : undefined) ?? []);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [from, setFrom] = useState<FigureSelection | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; rows: MarkRow[]; extra: number } | null>(null);
  const [brush, setBrush] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [asking, setAsking] = useState(false);
  const [arrived, setArrived] = useState(false);
  const canvas = useRef<HTMLDivElement>(null), host = useRef<HTMLDivElement>(null), waiting = useRef<HTMLElement>(null);
  // A record is read once the figure comes near the screen: a long Notebook reads only those seen.
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (near || !waiting.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) setNear(true); }, { rootMargin: '400px' });
    observer.observe(waiting.current);
    return () => observer.disconnect();
  }, [near]);
  const seen = useRef<Set<string> | null>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean; add: boolean; on: Element | null } | null>(null);
  const show = (s: FigureSelection) => { setSelected(new Set(s.marks ?? [])); setFrom(s); setSaveProblem(''); };

  // A file a cell has just written is shown before the cell has described it: no cell names those
  // bytes yet. Such a file is asked again when the page's events move on (the cell ending is one).
  const missedAt = useRef<number | undefined>(undefined), latest = useRef(cursor);
  latest.current = cursor;
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { if (missedAt.current !== undefined && cursor !== undefined && cursor !== missedAt.current) { missedAt.current = undefined; setAttempt(a => a + 1); } }, [cursor]);
  useEffect(() => {
    if (!near) return;
    let live = true; const asked = cursor;
    const warm = cachedInit();
    if (warm) {
      setLoaded(warm); setSelections(warm.selections); setProblem(''); setSaveProblem(''); setSelected(new Set()); setFrom(null); seen.current = null;
      callbacksRef.current.onResolved?.({ revision: warm.revision, occurrenceId: warm.occurrenceId, page: warm.page, pages: warm.pages, cellId: warm.cellId, sha256: warm.sha256, path: warm.path });
      return;
    }
    setLoaded(null); setProblem(''); setSaveProblem(''); setFallbackOnly(false); setSelected(new Set()); setFrom(null); seen.current = null;
    readView(client, projectId, ref).then(v => {
      if (!live) return;
      missedAt.current = undefined;
      try {
        const nextLoaded: Loaded = { ...v, svg: svgElement(v.record.svg) };
        setLoaded(nextLoaded); setSelections(v.selections);
        callbacksRef.current.onResolved?.({ revision: v.revision, occurrenceId: v.occurrenceId, page: v.page, pages: v.pages, cellId: v.cellId, sha256: v.sha256, path: v.path });
      }
      catch (e) { setProblem((e as Error).message); }
    }, e => {
      if (!live) return;
      // Events that arrived while it was asked are already past: ask again now.
      if (ref.sha256 && e?.error?.kind === 'not_found' && !e?.error?.details?.saved) {
        if (asked !== undefined && latest.current !== asked) setAttempt(a => a + 1);
        else { missedAt.current = asked; setFallbackOnly(true); }
      }
      else setProblem(e?.error?.message ?? e?.message ?? uiText("The figure could not be read."));
    });
    return () => { live = false; };
  }, [client, projectId, key, near, attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Marks people and Agents pointed to arrive with the page's events; always query the pinned
  // revision so a newer write at the same path/sha256 never replaces this open view's selections.
  useEffect(() => {
    if (!loaded || cursor === undefined) return;
    let live = true;
    const pinnedQuery = /^fr-[a-f0-9]{32}$/.test(loaded.revision)
      ? { projectId, revision: loaded.revision, form: 'selections' }
      : { projectId, ...ref, form: 'selections' };
    client.call('figure.read', pinnedQuery).then(v => { if (live) setSelections(v.selections ?? []); }, () => {});
    return () => { live = false; };
  }, [cursor, loaded?.revision, client, projectId, key]); // eslint-disable-line react-hooks/exhaustive-deps

  // Each drawn element and the marks it stands for.
  const elements = useMemo(() => {
    if (!loaded) return [] as Array<{ el: Element; marks: string[] }>;
    // A cell of a heatmap or a tile says its value by its colour: it keeps it while others are
    // selected, and a selection outlines it.
    const tiles = new Set(loaded.record.figure.layers.flatMap((l, i) => tileGeom.test(l.geom) ? [i] : []));
    return [...loaded.svg.querySelectorAll('[data-rho]')].map(el => {
      const refs = elementMarks(loaded.record, el.getAttribute('data-rho')!);
      if (refs.some(r => tiles.has(r.layer))) el.classList.add('fig-tile');
      return { el, marks: refs.map(markName) };
    });
  }, [loaded]);
  useEffect(() => {
    if (!loaded || !onMarkSurface) return;
    onMarkSurface({ svg: loaded.svg, elements });
    return () => onMarkSurface(null);
  }, [loaded, elements, onMarkSurface]);
  const byElement = useMemo(() => new Map(elements.map(e => [e.el, e.marks])), [elements]);

  useLayoutEffect(() => {
    if (!loaded || !host.current) return;
    host.current.replaceChildren(loaded.svg);
    loaded.svg.setAttribute('aria-label', label);
  }, [loaded, label]);

  // An Agent's new marks show at once when the person has nothing selected.
  const agentMarks = selections.filter(s => s.marks?.length && !(author?.(s.by).mine ?? false));
  useEffect(() => {
    if (!loaded) return;
    const ids = new Set(agentMarks.map(s => s.selectionId));
    if (seen.current) {
      const fresh = agentMarks.find(s => !seen.current!.has(s.selectionId));
      if (fresh && selected.size === 0) { show(fresh); setArrived(true); setTimeout(() => setArrived(false), 1000); }
    }
    seen.current = ids;
  }, [selections, loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    for (const { el, marks } of elements) el.classList.toggle('fig-on', marks.some(m => selected.has(m)));
  }, [elements, selected]);

  useEffect(() => {
    if (!focusNote?.marks?.length) return;
    setFrom(null);
    setSelected(new Set(focusNote.marks));
  }, [focusNote?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const lastLayer = useRef<{ key: string; layer: number } | null>(null);
  const activeLayer = useMemo(() => {
    if (!loaded) return 0;
    if (selected.size > 0) {
      const groups = groupsOf(loaded.record, [...selected]);
      if (groups.length > 0) return groups[0]!.layer;
    }
    const preferred = lastLayer.current?.key === fullKey ? lastLayer.current.layer : linkedTableLayer;
    if (preferred !== undefined && loaded.record.figure.layers[preferred]) return preferred;
    return Math.max(0, loaded.record.figure.layers.findIndex(l => l.bound !== 'none'));
  }, [loaded, selected, fullKey, linkedTableLayer]);
  useEffect(() => {
    if (loaded && selected.size) lastLayer.current = { key: fullKey, layer: activeLayer };
  }, [loaded, selected, activeLayer, fullKey]);

  const baseTable = useMemo(() => loaded ? buildFigureTable(loaded.record, activeLayer) : null, [loaded, activeLayer]);
  const callbacksRef = useRef({ onAsk, onPublish, onOpenTable, onResolved, author });
  callbacksRef.current = { onAsk, onPublish, onOpenTable, onResolved, author };
  const askRef = useRef<(() => Promise<void>) | undefined>(undefined);

  const pinnedRevision = loaded && /^fr-[a-f0-9]{32}$/.test(loaded.revision) ? loaded.revision : undefined;
  const datasetKey = pinnedRevision ? projectId + ':rev:' + pinnedRevision : fullKey;

  const dataset = useMemo<FigureTableDataset | null>(() => {
    if (!loaded || !baseTable) return null;
    const { record } = loaded;
    const marksArr = [...selected];
    const groups = marksArr.length ? groupsOf(record, marksArr) : [];
    const who = from ? callbacksRef.current.author?.(from.by).name ?? 'Agent' : undefined;
    const isAgent = !!from && !(callbacksRef.current.author?.(from.by).mine ?? false);
    const pinnedRef = {
      ...ref,
      ...(pinnedRevision ? { revision: pinnedRevision } : {}),
      ...(loaded.page !== undefined ? { page: loaded.page } : {}),
    };
    const activeLayerSpec = record.figure.layers[baseTable.layer];
    const activeSourceId = activeLayerSpec?.source ?? activeLayerSpec?.membershipSource ?? null;
    const activeSource = activeSourceId ? record.sources.find(s => s.id === activeSourceId) : undefined;
    const sourceBinding = activeSource ? {
      source: activeSource.id,
      ...(activeSource.resource ? { resource: activeSource.resource } : {}),
      ...(activeSource.namespace ? { namespace: activeSource.namespace } : {}),
      keyColumn: activeSource.key,
    } : undefined;
    const membership = marksArr.length
      ? marksEntityMembership(record, marksArr.map(m => parseMark(m)!).filter(Boolean))
      : [];
    const selectedKeys = membership.find(m => !activeSourceId || m.source === activeSourceId)?.keys ?? membership[0]?.keys;
    return {
      figureKey: datasetKey,
      ...(pinnedRevision ? { revision: pinnedRevision } : {}),
      ...(loaded.occurrenceId ? { occurrenceId: loaded.occurrenceId } : {}),
      ref: pinnedRef,
      label: name ?? label,
      origin: baseTable.origin,
      layer: baseTable.layer,
      keyColumn: baseTable.keyColumn,
      ...(sourceBinding ? { sourceBinding } : {}),
      ...(selectedKeys?.length ? { selectedKeys } : {}),
      columns: baseTable.columns,
      rows: baseTable.rows,
      selectedMarks: selected,
      selection: marksArr.length ? {
        count: marksArr.length,
        summary: groupsText(record, groups),
        isAgent,
        who,
        note: from?.note || undefined,
      } : null,
      selectMarks: (marks: string[]) => {
        canvas.current?.querySelector('.fig-hover')?.classList.remove('fig-hover');
        setTip(null);
        setFrom(null);
        setSaveProblem('');
        setSelected(new Set(marks));
      },
      selectByRows: (picked: ReadonlyArray<Record<string, unknown>>) => {
        const matched = matchMarksFromTableRows(baseTable.rows, baseTable.columns, baseTable.keyColumn, picked);
        if (!matched.length) return 0;
        setFrom(null);
        setSaveProblem('');
        setSelected(new Set(matched));
        return matched.length;
      },
      selectByEntityKeys: (query: { resource?: { id: string; version: string }; namespace?: string; keyColumn?: string; keys: readonly string[] }) => {
        // Strict version and namespace gate when both sides carry a versioned resource reference.
        if (query.resource && sourceBinding?.resource) {
          if (query.resource.id !== sourceBinding.resource.id || query.resource.version !== sourceBinding.resource.version) return 0;
        }
        if (query.namespace && sourceBinding?.namespace && query.namespace !== sourceBinding.namespace) return 0;
        const hits = findMarksForKeys(record, query);
        const matched = [...new Set(hits.map(h => h.mark))];
        if (!matched.length) return 0;
        setFrom(null);
        setSaveProblem('');
        setSelected(new Set(matched));
        return matched.length;
      },
      ask: callbacksRef.current.onAsk ? () => { void askRef.current?.(); } : undefined,
      clear: () => { setTip(null); setSelected(new Set()); setFrom(null); setSaveProblem(''); },
    };
  }, [loaded, baseTable, datasetKey, pinnedRevision, ref, name, label, selected, from]);

  useEffect(() => {
    const publish = callbacksRef.current.onPublish;
    if (!publish) return;
    publish(dataset);
  }, [dataset]);

  useEffect(() => () => { callbacksRef.current.onPublish?.(null); }, [datasetKey]);

  if (problem || !loaded) return <figure ref={waiting} className={'fig' + (fit ? ' fit' : '')} data-rho-figure-state={problem ? 'error' : fallbackOnly ? 'empty' : 'loading'}>
    {fallback}
    {problem && <p className="fig-note">{uiText("The plot shows as a picture:")} {problem}</p>}
  </figure>;
  const { record } = loaded;

  const choose = (marks: string[], add: boolean) => {
    setFrom(null);
    setSaveProblem('');
    setSelected(previous => {
      if (!add) return new Set(marks);
      const next = new Set(previous), all = marks.every(m => next.has(m));
      for (const m of marks) if (all) next.delete(m); else next.add(m);
      return next;
    });
  };
  const at = (event: { clientX: number; clientY: number }) => { const box = canvas.current!.getBoundingClientRect(); return { x: event.clientX - box.left, y: event.clientY - box.top }; };
  const markAt = (target: EventTarget | null) => (target as Element | null)?.closest?.('[data-rho]') ?? null;
  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    const p = at(event);
    drag.current = { ...p, moved: false, add: event.shiftKey || event.metaKey || event.ctrlKey, on: markAt(event.target) };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const p = at(event), d = drag.current;
    if (d) {
      if (!d.moved && Math.hypot(p.x - d.x, p.y - d.y) < figureViewLimits.brushPx) return;
      d.moved = true; setTip(null);
      setBrush({ x: Math.min(d.x, p.x), y: Math.min(d.y, p.y), w: Math.abs(p.x - d.x), h: Math.abs(p.y - d.y) });
      return;
    }
    const el = markAt(document.elementFromPoint(event.clientX, event.clientY));
    canvas.current?.querySelector('.fig-hover')?.classList.remove('fig-hover');
    if (!el) { setTip(null); return; }
    el.classList.add('fig-hover');
    const marks = byElement.get(el) ?? [];
    const rows = marks.slice(0, 1).map(m => markRow(record, parseMark(m)!)).filter((r): r is MarkRow => !!r);
    setTip({ x: p.x, y: p.y, rows, extra: marks.length - rows.length });
  };
  const onPointerUp = (event: React.PointerEvent) => {
    const d = drag.current; drag.current = null; setBrush(null);
    if (!d) return;
    if (d.moved) {
      const box = canvas.current!.getBoundingClientRect(), p = at(event);
      const left = box.left + Math.min(d.x, p.x), right = box.left + Math.max(d.x, p.x), top = box.top + Math.min(d.y, p.y), bottom = box.top + Math.max(d.y, p.y);
      const hit: string[] = [];
      for (const { el, marks } of elements) {
        const r = el.getBoundingClientRect();
        if (r.right >= left && r.left <= right && r.bottom >= top && r.top <= bottom) hit.push(...marks);
      }
      choose([...new Set(hit)], d.add);
    } else if (d.on) choose(byElement.get(d.on) ?? [], d.add);
    else if (!d.add) { setSelected(new Set()); setFrom(null); }
  };
  const onLeave = () => { canvas.current?.querySelector('.fig-hover')?.classList.remove('fig-hover'); setTip(null); };

  const ask = async () => {
    if (!onAsk || !selected.size) return;
    if (selected.size > figureViewLimits.maxSelectionMarks) {
      setSaveProblem(uiText("A saved selection holds at most {0} marks ({1} selected). Narrow the selection before asking the Agent.", figureViewLimits.maxSelectionMarks.toLocaleString(), selected.size.toLocaleString()));
      return;
    }
    setSaveProblem('');
    setAsking(true);
    try {
      const target = pinnedRevision
        ? { revision: pinnedRevision, ...(loaded.page !== undefined ? { page: loaded.page } : {}) }
        : ref;
      const { selection } = await client.call('figure.select', { projectId, ...target, marks: [...selected], changeId: 'ask-' + crypto.randomUUID() });
      const resolvedFile = file ? { ...file, ...(pinnedRevision ? { revision: pinnedRevision } : {}), ...(loaded.page !== undefined ? { page: loaded.page } : {}) } : undefined;
      onAsk({
        selectionId: selection.selectionId,
        ...(selection.revision ?? pinnedRevision ? { revision: selection.revision ?? pinnedRevision } : {}),
        ...(selection.occurrenceId ?? loaded.occurrenceId ? { occurrenceId: selection.occurrenceId ?? loaded.occurrenceId } : {}),
        ...(resolvedFile ? { file: resolvedFile } : { cellId: loaded.cellId ?? cellId, plot }),
        count: selection.count,
        label: `${groupsText(record, groupsOf(record, selection.marks ?? [...selected]))} · ${name ?? label}`,
      });
    } catch (e: any) {
      // Preserve the displayed SVG and local selection on conflict or refusal; never discard user selection or silently resend.
      setSaveProblem(e?.error?.message ?? e?.message ?? uiText("The selection could not be kept."));
    }
    finally { setAsking(false); }
  };
  askRef.current = ask;

  const pinNote = () => {
    if (!onPinNote || !selected.size) return;
    const marksArr = [...selected].slice(0, 500);
    const groups = groupsOf(record, marksArr);
    const primary = groups[0];
    let entities: { keyColumn: string; values: string[] } | undefined;
    if (primary) {
      const keyCol = primary.rows.find(r => r.key)?.key?.column ?? primary.rows.find(r => r.memberKeys)?.memberKeys?.column;
      if (keyCol) {
        const directVals = primary.rows.map(r => r.key?.value).filter(v => v !== null && v !== undefined).map(String);
        const memberVals = primary.rows.flatMap(r => (r.memberKeys?.values ?? []).filter(v => v !== null && v !== undefined).map(String));
        const vals = [...new Set([...directVals, ...memberVals])].slice(0, 200);
        if (vals.length > 0) entities = { keyColumn: keyCol === '.rownames' ? 'row' : keyCol, values: vals };
      }
    }
    onPinNote({
      figure: {
        ...ref,
        ...(pinnedRevision ? { revision: pinnedRevision } : {}),
        ...(loaded.occurrenceId ? { occurrenceId: loaded.occurrenceId } : {}),
        ...(loaded.page !== undefined ? { page: loaded.page } : {}),
      },
      layer: primary?.layer ?? activeLayer,
      marks: marksArr,
      ...(entities ? { entities } : {}),
      label: `${groupsText(record, groups)} · ${name ?? label}`,
    });
  };

  const coordinates = baseTable?.origin === 'rectangle coordinates';
  const bound = record.figure.layers.filter(l => l.bound !== 'none').length;
  // What the record could not do, and what it noticed: marks drawn elsewhere than their values,
  // labels that name other rows than the values beside them.
  const notes = dedupeFigureNotes(record.problems, record.figure.layers);
  const inlineNotes = notes.length === 1 && notes[0]!.length <= 160;
  const agentShown = !!from && !(author?.(from.by).mine ?? false);
  const openTable = onOpenTable && dataset && dataset.rows.length > 0 ? () => onOpenTable(dataset) : undefined;
  return <figure className={'fig' + (fit ? ' fit' : '')} data-rho-figure-state="ready" style={fit || !width ? undefined : { maxWidth: Math.round(width / 2) }}
    onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && selected.size) { event.stopPropagation(); setSelected(new Set()); setFrom(null); } }}>
    {agentMarks.length > 0 && <div className="fig-marks" role="group" aria-label={uiText("Marks the Agent pointed to")}>
      {agentMarks.slice(0, 4).map(s => <button key={s.selectionId} type="button" className="fig-mark-chip" aria-pressed={from?.selectionId === s.selectionId}
        title={s.note || undefined} onClick={() => from?.selectionId === s.selectionId ? (setSelected(new Set()), setFrom(null)) : show(s)}>
        <strong>{author?.(s.by).name ?? 'Agent'}</strong><span>{s.note || plural(s.count, 'mark')}</span>
      </button>)}
    </div>}
    <div ref={canvas} className={'fig-canvas' + (selected.size ? ' has-sel' : '') + (agentShown ? ' agent' : '') + (arrived ? ' arrived' : '')} tabIndex={0}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { drag.current = null; setBrush(null); }} onPointerLeave={onLeave}
      aria-describedby={undefined}>
      <div ref={host} style={fit ? { width: '100%', height: '100%' } : undefined} />
      {brush && <div className="fig-brush" style={{ left: brush.x, top: brush.y, width: brush.w, height: brush.h }} />}
      {tip && tip.rows[0] && <Tip record={record} tip={tip} box={canvas.current?.getBoundingClientRect()} />}
    </div>
    {selected.size > 0 && onPinNote && renderPinAction?.(pinNote)}
    {selected.size > 0 ? <Selected record={record} marks={[...selected]} from={from} who={from ? author?.(from.by).name ?? 'Agent' : undefined} agent={agentShown}
      asking={asking} saveProblem={saveProblem} onAsk={onAsk ? ask : undefined} onPinNote={onPinNote ? pinNote : undefined} onOpenTable={openTable} linkedTableOpen={!!linkedTableOpen} onClear={() => { setSelected(new Set()); setFrom(null); setSaveProblem(''); }} />
      : <div className="fig-hint-bar"><p className="fig-hint">{bound ? <>{coordinates ? uiText("These rectangles show plotted values. Source rows are unavailable.") : uiText("Point at a mark to inspect its values.")} <b>{uiText("Click")}</b> {uiText("or")} <b>{uiText("drag")}</b> {uiText("to select")}{onAsk ? uiText(", then ask the Agent") : ''}.{openTable && <> <button type="button" className="fig-hint-link" onClick={openTable}>{linkedTableOpen ? uiText("Show linked table") : coordinates ? uiText("View coordinates") : uiText("Open data in Table")}</button></>}</> : uiText("Nothing in this plot could be bound to its rows.")}
        {inlineNotes && <> {notes[0]}</>}</p>
        {notes.length > 0 && !inlineNotes && <details className="fig-notes"><summary>{uiText("Details")} ({notes.length})</summary><ul>{notes.map((n, i) => <li key={i}>{n}</li>)}</ul></details>}</div>}
  </figure>;
}

const TableLinkIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 10h18M9 10v10" /></svg>;

function Tip({ record, tip, box }: { record: FigureRecord; tip: { x: number; y: number; rows: MarkRow[]; extra: number }; box?: DOMRect }) {
  const row = tip.rows[0]!, facets = Object.entries(row.facets).map(([k, v]) => `${k} ${v}`).join(', ');
  const heading = title(row);
  const fields = rowFields(record, row, figureViewLimits.tipColumns + (row.key ? 1 : 0)).filter(([name, value]) => value !== null && !(row.key && name === (row.key.column === '.rownames' ? 'row' : row.key.column)));
  // Beside the pointer where the tip fits, to its right or else to its left; in a figure narrower than
  // that (a phone), across the figure's width, above or below the pointer.
  const wide = box ? Math.min(280, box.width) : 280, below = box && tip.y < 120;
  const side = !box || tip.x + 14 + wide <= box.width ? 'right' : tip.x - 14 - wide >= 0 ? 'left' : 'across';
  const across = side === 'across' ? Math.max(0, Math.min(tip.x - wide / 2, box!.width - wide)) : undefined;
  return <div className="fig-tip" style={{ left: side === 'right' ? tip.x + 14 : across, right: side === 'left' ? box!.width - tip.x + 14 : undefined, width: side === 'across' ? wide : undefined, maxWidth: wide,
    top: below ? tip.y + 16 : undefined, bottom: below ? undefined : (box ? box.height - tip.y + 12 : undefined) }}>
    <small>{row.geom === 'rect' && !record.figure.layers[row.layer]?.source && !record.figure.layers[row.layer]?.membershipSource ? uiText("Rectangle coordinates") : row.geom}{facets ? ' · ' + facets : ''}{row.memberCount ? (" · " + uiText("{0} source rows", row.memberCount)) : tip.extra > 0 ? (" " + uiText("· one of {0} rows", tip.extra + 1)) : ''}</small>
    {heading && <b>{heading}</b>}
    {fields.length > 0 && <dl>{fields.map(([name, value]) => <div key={name} style={{ display: 'contents' }}><dt>{name}</dt><dd>{fmt(value)}</dd></div>)}</dl>}
  </div>;
}

function Selected({ record, marks, from, who, agent, asking, saveProblem, onAsk, onPinNote, onOpenTable, linkedTableOpen, onClear }: {
  record: FigureRecord; marks: string[]; from: FigureSelection | null; who?: string; agent: boolean; asking: boolean; saveProblem?: string;
  onAsk?: () => void; onPinNote?: () => void; onOpenTable?: () => void; linkedTableOpen?: boolean; onClear: () => void;
}) {
  const groups = useMemo(() => groupsOf(record, marks), [record, marks]);
  const what = groupsText(record, groups);
  const origin = (layer: number) => { const l = record.figure.layers[layer]!; return l.source ? uiText("rows of {0}", l.source === 'data' ? uiText("the plot's data") : l.source) : uiText("computed by {0}", l.stat.toLowerCase()); };
  const drawnAgain = groups.filter(g => g.also.length).map(g => uiText("the {0} {1} also drawn as {2}", plural(g.rows.length, markWord(record.figure.layers[g.layer]!.geom)), g.rows.length === 1 ? 'is' : 'are', g.also.map(l => markWord(record.figure.layers[l]!.geom) + 's').join(' and ')));
  const overLimit = marks.length > figureViewLimits.maxSelectionMarks;
  return <section className={'fig-sel' + (agent ? ' agent' : '') + (onOpenTable ? ' compact' : '')} aria-label={uiText("Selected marks")}>
    <div className="fig-sel-head">
      <div className="fig-sel-title">
        <span className="fig-sel-dot" aria-hidden="true" />
        <h4>{agent ? uiText("{0} marked {1}", who, what) : uiText("{0} selected", what)}</h4>
        <p>{[...groups.map(g => origin(g.layer)).filter((t, i, a) => a.indexOf(t) === i), ...drawnAgain].join(' · ')}</p>
      </div>
      <div className="fig-sel-actions">
        {onOpenTable && <button type="button" className={'fig-sel-table' + (linkedTableOpen ? ' linked' : '')} onClick={onOpenTable}
          title={linkedTableOpen ? uiText("Focus the linked Table view showing these rows") : uiText("Inspect and filter these rows in Rho's Table view")}>
          <TableLinkIcon /><span>{linkedTableOpen ? uiText("In Table") : uiText("View in Table")}</span>
        </button>}
        {onPinNote && <button type="button" className="secondary" onClick={onPinNote} title={uiText("Pin a sticky note on these selected plot marks")}>{uiText("Note on selection")}</button>}
        {onAsk && <button type="button" className="primary" disabled={asking} onClick={onAsk}>{asking ? uiText("Keeping…") : uiText("Ask the Agent")}</button>}
        <button type="button" className="secondary" onClick={onClear}>{uiText("Clear")}</button>
      </div>
    </div>
    {overLimit && !saveProblem && <p className="fig-note" role="status">{uiText("A saved selection holds at most {0} marks ({1} selected). Narrow the selection before asking the Agent.", figureViewLimits.maxSelectionMarks.toLocaleString(), marks.length.toLocaleString())}</p>}
    {saveProblem && <p className="fig-note" role="alert">{saveProblem}</p>}
    {from?.note && <p className="fig-sel-note">{from.note}</p>}
    {!onOpenTable && groups.slice(0, 3).map(g => <Rows key={g.layer} record={record} layer={g.layer} rows={g.rows} />)}
  </section>;
}

function Rows({ record, layer, rows }: { record: FigureRecord; layer: number; rows: MarkRow[] }) {
  const shown = rows.slice(0, figureViewLimits.tableRows);
  const fields = rowFields(record, shown[0]!, figureViewLimits.tableColumns).map(([name]) => name);
  const facets = [...new Set(shown.flatMap(r => Object.keys(r.facets)))].filter(f => !fields.includes(f));
  const columns = [...facets, ...fields].slice(0, Math.max(figureViewLimits.tableColumns, facets.length + 1));
  const value = (r: MarkRow, name: string) => { const held = name === 'row' ? '.rownames' : name;
    return facets.includes(name) ? r.facets[name] ?? null : r.values && held in r.values ? r.values[held] ?? null : r.built[name] ?? null; };
  return <>
    <div className="fig-table-wrap">
      <table className="fig-table">
        <thead><tr>{columns.map(c => <th key={c} scope="col">{c}</th>)}</tr></thead>
        <tbody>{shown.map(r => <tr key={r.mark}>{columns.map(c => { const v = value(r, c); return <td key={c} className={typeof v === 'number' ? 'num' : undefined} title={v === null ? undefined : String(v)}>{fmt(v)}</td>; })}</tr>)}</tbody>
      </table>
    </div>
    {rows.length > shown.length && <p className="fig-more">{rows.length - shown.length} {uiText("more")} {plural(rows.length - shown.length, markWord(record.figure.layers[layer]!.geom)).replace(/^\d+ /, '')} {rows.length - shown.length === 1 ? uiText("is") : uiText("are")} {uiText("selected; the Agent reads them all.")}</p>}
  </>;
}
