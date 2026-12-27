// A figure record as an R describer wrote it (r/figures.R): the picture as SVG whose drawn
// elements name the marks they stand for, each layer's built marks, and the rows of the plot's
// data those marks came from. Nothing here interprets a plot; it reads what was bound.
//
// A mark is named "L.M": layer L of the figure (counted from 0 over every plot of a
// composition) and built row M of that layer (from 0). A drawn element of unit U names itself
// data-rho="U.E": element E of the unit stands for the marks the unit lists at E (one row, or a
// group such as one box or one line).

export type Cell = string | number | boolean | null;
export interface FigureColumn { name: string; type: 'number' | 'integer' | 'text' | 'logical' | 'list'; values: Cell[] }
export interface FigureSource {
  id: string; rows: number; columnsTotal: number; key: string | null; index: number[]; columns: FigureColumn[];
  resource?: { id: string; version: string };
  namespace?: string;
  basis?: 'observed' | 'declared' | 'imported';
}
export interface FigureLayer {
  plot: number; layer: number; geom: string; stat: string; position: string; mapping: Record<string, string>;
  constants: Record<string, string | number>; source: string | null; membershipSource?: string | null; marks: number; units: number; bound: 'mark' | 'group' | 'none'; unbound?: string[]; notes?: string[];
}
export interface FigureMarks { panel: number[]; group: number[]; row: number[] | null; members?: Array<number[] | null> | null; columns: FigureColumn[] }
export interface FigureUnit { layer: number; panel: number; marks: number[][] }
export interface FigureScale { aesthetic: string; title: string; breaks: string[]; values: string[] }
export interface FigurePlot {
  plot: number; title?: string | null; subtitle?: string | null; caption?: string | null; labels: Record<string, string>;
  panels: Array<{ panel: number; facets: Record<string, string> }>; facet: string; coord: string; scales: FigureScale[];
  positions: Partial<Record<'x' | 'y', { discrete: boolean; levels?: string[]; range?: number[] }>>;
}
export interface FigureRecord {
  schema: 'rho.figure/1'; describer: string; size: { width: number; height: number; units: string }; versions: Record<string, string>; seconds: number;
  geometryBasis?: 'single-draw' | 'rebuilt' | 'declared-boxes' | 'none';
  geometryAligned?: boolean;
  svg: string; problems: string[]; units: FigureUnit[];
  figure: { kind: string; title?: string | null; plots: FigurePlot[]; layers: FigureLayer[] };
  marks: FigureMarks[]; sources: FigureSource[];
}

// jsonlite writes a list or an empty named list as [], and some vectors of one as a scalar.
const list = <T>(v: unknown): T[] => Array.isArray(v) ? v as T[] : v === null || v === undefined ? [] : [v as T];
const named = <T>(v: unknown): Record<string, T> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, T> : {};
const columns = (v: unknown): FigureColumn[] => list<any>(v).map(c => ({ name: String(c.name), type: c.type, values: list<Cell>(c.values) }));

export function parseRecord(bytes: Uint8Array | string): FigureRecord {
  const raw = JSON.parse(typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes));
  if (raw?.schema !== 'rho.figure/1' || typeof raw.svg !== 'string') throw new Error('This is not a figure record this version reads.');
  return {
    ...raw, problems: list<string>(raw.problems),
    units: list<any>(raw.units).map(u => ({ layer: u.layer, panel: u.panel, marks: list<unknown>(u.marks).map(m => list<number>(m)) })),
    figure: {
      ...raw.figure,
      plots: list<any>(raw.figure?.plots).map(p => ({ ...p, labels: named<string>(p.labels), panels: list<any>(p.panels).map(x => ({ panel: x.panel, facets: named<string>(x.facets) })),
        scales: list<any>(p.scales).map(s => ({ ...s, breaks: list<string>(s.breaks), values: list<string>(s.values) })), positions: named<any>(p.positions) })),
      layers: list<any>(raw.figure?.layers).map(l => ({ ...l, mapping: named<string>(l.mapping), constants: named<string | number>(l.constants), unbound: l.unbound ? list<string>(l.unbound) : undefined, notes: l.notes ? list<string>(l.notes) : undefined })),
    },
    marks: list<any>(raw.marks).map(m => ({
      panel: list<number>(m.panel),
      group: list<number>(m.group),
      row: m.row === null || m.row === undefined ? null : list<number>(m.row),
      ...(m.members !== undefined && m.members !== null ? {
        members: Array.isArray(m.members)
          ? m.members.map((entry: unknown) => entry === null || entry === undefined ? null : list<number>(entry))
          : null,
      } : {}),
      columns: columns(m.columns),
    })),
    sources: list<any>(raw.sources).map(s => ({
      ...s,
      key: s.key ?? null,
      index: list<number>(s.index),
      columns: columns(s.columns),
      ...(s.resource && typeof s.resource.id === 'string' && typeof s.resource.version === 'string' ? { resource: { id: s.resource.id, version: s.resource.version } } : {}),
      ...(typeof s.namespace === 'string' ? { namespace: s.namespace } : {}),
      ...(s.basis === 'observed' || s.basis === 'declared' || s.basis === 'imported' ? { basis: s.basis } : {}),
    })),
  };
}

// A record's SVG as a browser parses it: an svg tag without its namespace is given it; one that
// names it (xml2 writes it after an XML declaration) keeps the one it has. A second xmlns is an
// error to libxml2, which parses XML in Safari and in Chromium before its Rust parser (Electron 37
// and the apps built on it).
export const svgNamespace = 'http://www.w3.org/2000/svg';
export function svgSource(text: string): string {
  const tag = /<svg\b[^>]*>/.exec(text)?.[0] ?? '';
  return /\sxmlns\s*=/.test(tag) ? text : text.replace(/<svg\b/, `<svg xmlns="${svgNamespace}"`);
}

export interface MarkRef { layer: number; mark: number }
export const markName = (m: MarkRef) => `${m.layer}.${m.mark}`;
export function parseMark(name: string): MarkRef | null {
  const m = /^(\d{1,4})\.(\d{1,7})$/.exec(name);
  return m ? { layer: Number(m[1]), mark: Number(m[2]) } : null;
}
// The marks one drawn element stands for.
export function elementMarks(record: FigureRecord, attribute: string): MarkRef[] {
  const m = /^(\d+)\.(\d+)$/.exec(attribute);
  if (!m) return [];
  const unit = record.units[Number(m[1])];
  return (unit?.marks[Number(m[2])] ?? []).map(mark => ({ layer: unit!.layer, mark }));
}

function findSourceIndex(source: FigureSource, row: number): number {
  let lo = 0, hi = source.index.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, v = source.index[mid]!;
    if (v === row) return mid;
    if (v < row) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

// The source row a mark came from, as its position in the source and in the kept rows.
function sourceRow(record: FigureRecord, ref: MarkRef) {
  const layer = record.figure.layers[ref.layer], marks = record.marks[ref.layer];
  if (!layer?.source || !marks?.row) return null;
  const source = record.sources.find(s => s.id === layer.source);
  const row = marks.row[ref.mark];
  if (!source || row === undefined) return null;
  return { source, row, at: findSourceIndex(source, row) };
}
const valueAt = (column: FigureColumn, at: number) => at >= 0 ? column.values[at] ?? null : null;

const MAX_INLINE_MEMBER_KEYS = 500;
const MAX_INLINE_MEMBER_VALUES = 50;

// What a mark shows: its layer, its panel's facets, its own built values (a computed count, a box's
// quartiles, a position on a discrete axis by its level) and, when it came from one or many rows of
// the plot's data, those rows and keys.
export interface MarkRow {
  mark: string; layer: number; geom: string; plot: number; facets: Record<string, string>;
  built: Record<string, Cell>; source?: string;
  resource?: { id: string; version: string }; namespace?: string;
  row?: number; key?: { column: string; value: Cell }; values?: Record<string, Cell>;
  memberCount?: number;
  memberRows?: number[];
  memberKeys?: { column: string; values: Cell[]; truncated?: boolean };
  memberValues?: Array<Record<string, Cell>>;
}
export function markRow(record: FigureRecord, ref: MarkRef): MarkRow | null {
  const layer = record.figure.layers[ref.layer], marks = record.marks[ref.layer];
  if (!layer || !marks || ref.mark < 0 || ref.mark >= layer.marks) return null;
  const plot = record.figure.plots.find(p => p.plot === layer.plot);
  const panel = marks.panel[ref.mark];
  const facets = plot?.panels.find(p => p.panel === panel)?.facets ?? {};
  const built: Record<string, Cell> = {};
  for (const c of marks.columns) {
    let v = c.values[ref.mark] ?? null;
    const axis = c.name === 'x' || c.name === 'y' ? plot?.positions[c.name] : undefined;
    if (axis?.discrete && typeof v === 'number' && Number.isInteger(v) && axis.levels?.[v - 1] !== undefined) v = axis.levels[v - 1]!;
    built[c.name] = v;
  }
  const out: MarkRow = { mark: markName(ref), layer: ref.layer, geom: layer.geom, plot: layer.plot, facets, built };
  const found = sourceRow(record, ref);
  if (found) {
    out.source = found.source.id; out.row = found.row;
    if (found.source.resource) out.resource = found.source.resource;
    if (found.source.namespace) out.namespace = found.source.namespace;
    out.values = Object.fromEntries(found.source.columns.map(c => [c.name, valueAt(c, found.at)]));
    if (found.source.key) out.key = { column: found.source.key, value: out.values[found.source.key] ?? null };
    return out;
  }
  const memberList = marks.members?.[ref.mark];
  const memberSourceId = layer.membershipSource ?? layer.source;
  if (memberSourceId && Array.isArray(memberList) && memberList.length > 0) {
    const source = record.sources.find(s => s.id === memberSourceId);
    if (source) {
      out.source = source.id;
      if (source.resource) out.resource = source.resource;
      if (source.namespace) out.namespace = source.namespace;
      out.memberCount = memberList.length;
      out.memberRows = memberList.slice(0, MAX_INLINE_MEMBER_KEYS);
      if (source.key) {
        const keyCol = source.columns.find(c => c.name === source.key);
        if (keyCol) {
          const vals = memberList.slice(0, MAX_INLINE_MEMBER_KEYS).map(r => valueAt(keyCol, findSourceIndex(source, r)));
          out.memberKeys = { column: source.key, values: vals, ...(memberList.length > MAX_INLINE_MEMBER_KEYS ? { truncated: true } : {}) };
        }
      }
      out.memberValues = memberList.slice(0, MAX_INLINE_MEMBER_VALUES).map(r => {
        const at = findSourceIndex(source, r);
        return Object.fromEntries(source.columns.map(c => [c.name, valueAt(c, at)]));
      });
    }
  }
  return out;
}

// Marks whose row (or member row, or built value) satisfies a condition: column op value.
export type Op = 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge' | 'in' | 'contains';
export interface Where { column: string; op: Op; value: Cell | Cell[]; layer?: number }
export function matchMarks(record: FigureRecord, where: Where[], maximum: number) {
  const test = (v: Cell, w: Where) => {
    if (w.op === 'in') return Array.isArray(w.value) && w.value.some(x => x === v || String(x) === String(v));
    const target = w.value as Cell;
    if (w.op === 'contains') return v !== null && String(v).toLowerCase().includes(String(target).toLowerCase());
    if (w.op === 'eq') return v === target || (v !== null && target !== null && String(v) === String(target));
    if (w.op === 'ne') return !(v === target || (v !== null && target !== null && String(v) === String(target)));
    if (v === null || target === null) return false;
    const a = typeof v === 'number' ? v : Number(v), b = typeof target === 'number' ? target : Number(target);
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
    return w.op === 'lt' ? a < b : w.op === 'le' ? a <= b : w.op === 'gt' ? a > b : a >= b;
  };
  const found: MarkRef[] = []; let total = 0;
  const layers = record.figure.layers.map((_, i) => i).filter(i => where.every(w => w.layer === undefined || w.layer === i));
  for (const layerIdx of layers) {
    const layer = record.figure.layers[layerIdx]!;
    const layerMarks = record.marks[layerIdx];
    const sourceId = layer.source ?? layer.membershipSource ?? null;
    const source = sourceId ? record.sources.find(s => s.id === sourceId) : undefined;
    const n = layer.marks;
    for (let mark = 0; mark < n; mark++) {
      const row = markRow(record, { layer: layerIdx, mark });
      if (!row) continue;
      const readDirect = (column: string): Cell | undefined => row.values && column in row.values ? row.values[column] : column in row.built ? row.built[column] : undefined;
      let matched = where.every(w => { const v = readDirect(w.column); return v !== undefined && test(v, w); });
      if (!matched && source && layerMarks?.members?.[mark]?.length) {
        const members = layerMarks.members[mark]!;
        matched = members.some(rIdx => {
          const at = findSourceIndex(source, rIdx);
          if (at < 0) return false;
          return where.every(w => {
            const col = source.columns.find(c => c.name === w.column);
            const v = col ? valueAt(col, at) : (w.column in row.built ? row.built[w.column] : undefined);
            return v !== undefined && test(v, w);
          });
        });
      }
      if (matched) { total++; if (found.length < maximum) found.push({ layer: layerIdx, mark }); }
    }
  }
  return { marks: found, total };
}

// Extract all distinct source keys for a set of marks on a figure record (both 1-to-1 and aggregate marks).
export function marksEntityMembership(record: FigureRecord, marks: readonly MarkRef[]) {
  const bySource = new Map<string, {
    source: string;
    resource?: { id: string; version: string };
    namespace?: string;
    keyColumn: string;
    keys: Set<string>;
    markHits: Map<string, number>;
    markTotals: Map<string, number>;
  }>();
  for (const ref of marks) {
    const layer = record.figure.layers[ref.layer];
    const layerMarks = record.marks[ref.layer];
    const sourceId = layer?.source ?? layer?.membershipSource ?? null;
    if (!sourceId || !layerMarks) continue;
    const source = record.sources.find(s => s.id === sourceId);
    if (!source?.key) continue;
    const keyCol = source.columns.find(c => c.name === source.key);
    if (!keyCol) continue;
    const mk = markName(ref);
    const rows = layerMarks.row?.[ref.mark] !== undefined
      ? [layerMarks.row[ref.mark]!]
      : (layerMarks.members?.[ref.mark] ?? []);
    if (!rows.length) continue;
    let bucket = bySource.get(source.id);
    if (!bucket) {
      bucket = {
        source: source.id,
        ...(source.resource ? { resource: source.resource } : {}),
        ...(source.namespace ? { namespace: source.namespace } : {}),
        keyColumn: source.key,
        keys: new Set<string>(),
        markHits: new Map(),
        markTotals: new Map(),
      };
      bySource.set(source.id, bucket);
    }
    bucket.markTotals.set(mk, rows.length);
    for (const rIdx of rows) {
      const at = findSourceIndex(source, rIdx);
      const val = valueAt(keyCol, at);
      if (val !== null && val !== undefined) bucket.keys.add(String(val));
    }
  }
  return [...bySource.values()].map(b => ({
    source: b.source,
    ...(b.resource ? { resource: b.resource } : {}),
    ...(b.namespace ? { namespace: b.namespace } : {}),
    keyColumn: b.keyColumn,
    keys: [...b.keys],
  }));
}

// Find every mark in a record whose 1-to-1 row or aggregate membership overlaps a set of entity keys.
export function findMarksForKeys(
  record: FigureRecord,
  query: { keys: readonly string[]; keyColumn?: string; resource?: { id: string; version: string }; namespace?: string },
) {
  const wanted = new Set(query.keys);
  if (!wanted.size) return [] as Array<{ mark: string; layer: number; geom: string; source: string; keyColumn: string; matchedKeys: string[]; totalMembers: number; partial: boolean }>;
  const hits: Array<{ mark: string; layer: number; geom: string; source: string; keyColumn: string; matchedKeys: string[]; totalMembers: number; partial: boolean }> = [];
  for (let lIdx = 0; lIdx < record.figure.layers.length; lIdx++) {
    const layer = record.figure.layers[lIdx]!;
    const layerMarks = record.marks[lIdx];
    const sourceId = layer.source ?? layer.membershipSource ?? null;
    if (!sourceId || !layerMarks) continue;
    const source = record.sources.find(s => s.id === sourceId);
    if (!source?.key) continue;
    if (query.keyColumn && source.key !== query.keyColumn) continue;
    if (query.resource && source.resource && (source.resource.id !== query.resource.id || source.resource.version !== query.resource.version)) continue;
    if (query.namespace && source.namespace && source.namespace !== query.namespace) continue;
    const keyCol = source.columns.find(c => c.name === source.key);
    if (!keyCol) continue;
    for (let m = 0; m < layer.marks; m++) {
      const rows = layerMarks.row?.[m] !== undefined
        ? [layerMarks.row[m]!]
        : (layerMarks.members?.[m] ?? []);
      if (!rows.length) continue;
      const matched: string[] = [];
      for (const rIdx of rows) {
        const val = valueAt(keyCol, findSourceIndex(source, rIdx));
        if (val !== null && val !== undefined && wanted.has(String(val))) matched.push(String(val));
      }
      if (matched.length > 0) {
        hits.push({
          mark: `${lIdx}.${m}`,
          layer: lIdx,
          geom: layer.geom,
          source: source.id,
          keyColumn: source.key,
          matchedKeys: [...new Set(matched)],
          totalMembers: rows.length,
          partial: matched.length < rows.length,
        });
      }
    }
  }
  return hits;
}

// The figure as an Agent reads it first: what was drawn, from which data, and what was not bound.
export function figureSummary(record: FigureRecord) {
  return {
    describer: record.describer, kind: record.figure.kind, title: record.figure.title ?? null, size: record.size, versions: record.versions,
    ...(record.geometryBasis ? { geometryBasis: record.geometryBasis } : {}),
    ...(record.geometryAligned !== undefined ? { geometryAligned: record.geometryAligned } : {}),
    plots: record.figure.plots.map(p => ({ plot: p.plot, title: p.title ?? null, subtitle: p.subtitle ?? null, labels: p.labels, facet: p.facet, coord: p.coord,
      panels: p.panels.length, facets: p.panels.length > 1 ? p.panels.slice(0, 24).map(x => x.facets) : undefined,
      scales: p.scales.map(s => ({ aesthetic: s.aesthetic, title: s.title, breaks: s.breaks.slice(0, 24) })),
      positions: Object.fromEntries(Object.entries(p.positions).map(([k, v]) => [k, v?.discrete ? { discrete: true, levels: v.levels?.slice(0, 48), levelCount: v.levels?.length } : { discrete: false, range: v?.range }])) })),
    layers: record.figure.layers.map((l, i) => ({ layer: i, plot: l.plot, geom: l.geom, stat: l.stat, position: l.position, mapping: l.mapping, constants: l.constants,
      source: l.source, ...(l.membershipSource ? { membershipSource: l.membershipSource } : {}), marks: l.marks, bound: l.bound,
      ...(record.marks[i]?.members?.some(m => Array.isArray(m) && m.length > 0) ? { hasMembership: true } : {}),
      ...(l.unbound?.length ? { notBound: l.unbound } : {}), ...(l.notes?.length ? { notes: l.notes } : {}),
      builtColumns: record.marks[i]?.columns.map(c => c.name) ?? [] })),
    sources: record.sources.map(s => ({
      id: s.id, rows: s.rows, rowsWithMarks: s.index.length, key: s.key,
      ...(s.resource ? { resource: s.resource } : {}),
      ...(s.namespace ? { namespace: s.namespace } : {}),
      ...(s.basis ? { basis: s.basis } : {}),
      columns: s.columns.map(c => ({ name: c.name, type: c.type })), columnsTotal: s.columnsTotal,
    })),
    problems: record.problems,
  };
}
