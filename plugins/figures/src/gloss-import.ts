import { digest, requireThat } from '@rho-workspace/plugin-contracts';
import type { Cell, FigureColumn, FigureRecord } from './record.js';
import type { FigureCaptureOffer } from './store.js';

// Cold importer for external single-draw gloss capture bundles (`gloss/1`).
// Validates SVG/media, addressable marks, source tables and optional versioned resource pointers
// without running any R, Python or external producer code.
export interface GlossBundleSource {
  id: string;
  key: string | null;
  rows: Array<Record<string, Cell>>;
  resource?: { id: string; version: string };
  namespace?: string;
}

export interface GlossBundleMark {
  id?: string;
  geom?: string;
  built?: Record<string, Cell>;
  source?: string;
  row?: number;
  members?: number[];
  box?: [number, number, number, number];
}

export interface GlossCaptureBundle {
  schema?: 'gloss/1';
  captureId?: string;
  title?: string | null;
  path?: string;
  page?: number;
  size: { width: number; height: number; units?: string };
  svg?: string;
  mediaPngBase64?: string;
  marks: GlossBundleMark[];
  sources?: GlossBundleSource[];
}

export function glossBundleToOffer(bundle: GlossCaptureBundle, limits: { maxMarks?: number; maxColumns?: number } = {}): FigureCaptureOffer {
  const maxMarks = limits.maxMarks ?? 50000;
  const maxColumns = limits.maxColumns ?? 64;
  requireThat(bundle && typeof bundle === 'object', 'invalid', 'Expected a gloss capture bundle object.');
  requireThat(bundle.schema === undefined || bundle.schema === 'gloss/1', 'invalid', 'Unsupported gloss capture schema.');
  const { width, height, units = 'px' } = bundle.size ?? ({} as any);
  requireThat(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0, 'invalid', 'Gloss bundle requires positive dimensions.');
  requireThat(Array.isArray(bundle.marks) && bundle.marks.length > 0 && bundle.marks.length <= maxMarks, 'invalid', 'Gloss bundle marks must be non-empty and within budget.');
  requireThat(typeof bundle.svg === 'string' || typeof bundle.mediaPngBase64 === 'string', 'invalid', 'Gloss bundle requires svg or mediaPngBase64.');

  const mediaBytes = typeof bundle.mediaPngBase64 === 'string' ? Buffer.from(bundle.mediaPngBase64, 'base64') : null;
  let svg = bundle.svg ?? '';
  if (!svg && mediaBytes) {
    const rects: string[] = [];
    for (let i = 0; i < bundle.marks.length; i++) {
      const box = bundle.marks[i]!.box;
      if (!box) continue;
      requireThat(Array.isArray(box) && box.length === 4 && box.every(Number.isFinite), 'invalid', 'Expected finite mark box.');
      const [x, y, w, h] = box;
      rects.push(`<rect data-rho="0.${i}" x="${x}" y="${y}" width="${w}" height="${h}" fill="transparent"/>`);
    }
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><image width="${width}" height="${height}" href="data:image/png;base64,${mediaBytes.toString('base64')}"/>${rects.join('')}</svg>`;
  }

  const sources = (bundle.sources ?? []).map(src => {
    requireThat(typeof src.id === 'string' && src.id.length > 0 && Array.isArray(src.rows), 'invalid', 'Invalid gloss source table.');
    const colNames = src.rows.length ? Object.keys(src.rows[0]!).slice(0, maxColumns) : [];
    const columns: FigureColumn[] = colNames.map(name => {
      const values = src.rows.map(r => (r[name] ?? null) as Cell);
      const type = values.every(v => v === null || typeof v === 'number') ? 'number'
        : values.every(v => v === null || typeof v === 'boolean') ? 'logical' : 'text';
      return { name, type, values };
    });
    return {
      id: src.id,
      rows: src.rows.length,
      columnsTotal: src.rows.length ? Object.keys(src.rows[0]!).length : 0,
      key: src.key ?? null,
      index: src.rows.map((_, i) => i),
      columns,
      ...(src.resource ? { resource: src.resource } : {}),
      ...(src.namespace ? { namespace: src.namespace } : {}),
      basis: 'imported' as const,
    };
  });

  const builtKeys = [...new Set(bundle.marks.flatMap(m => Object.keys(m.built ?? {})))].slice(0, maxColumns);
  const builtCols: FigureColumn[] = builtKeys.map(name => {
    const values = bundle.marks.map(m => (m.built?.[name] ?? null) as Cell);
    const type = values.every(v => v === null || typeof v === 'number') ? 'number'
      : values.every(v => v === null || typeof v === 'boolean') ? 'logical' : 'text';
    return { name, type, values };
  });

  const hasSingleRows = bundle.marks.some(m => Number.isInteger(m.row));
  const hasMembers = bundle.marks.some(m => Array.isArray(m.members) && m.members.length > 0);
  const primarySource = bundle.marks.find(m => m.source)?.source ?? sources[0]?.id ?? null;
  const geom = bundle.marks.find(m => m.geom)?.geom ?? 'mark';

  const record: FigureRecord = {
    schema: 'rho.figure/1',
    describer: 'gloss/1',
    geometryBasis: 'single-draw',
    geometryAligned: true,
    size: { width, height, units },
    versions: { gloss: '1' },
    seconds: 0,
    svg,
    problems: [],
    units: [{ layer: 0, panel: 1, marks: bundle.marks.map((_, i) => [i]) }],
    figure: {
      kind: 'gloss',
      title: bundle.title ?? null,
      plots: [{
        plot: 1,
        title: bundle.title ?? null,
        labels: {},
        panels: [{ panel: 1, facets: {} }],
        facet: 'Null',
        coord: 'cartesian',
        scales: [],
        positions: {},
      }],
      layers: [{
        plot: 1,
        layer: 1,
        geom,
        stat: hasMembers ? 'aggregate' : 'identity',
        position: 'identity',
        mapping: {},
        constants: {},
        source: primarySource,
        marks: bundle.marks.length,
        units: 1,
        bound: hasMembers ? 'group' : 'mark',
        notes: ['Imported from an external gloss capture bundle.'],
      }],
    },
    marks: [{
      panel: bundle.marks.map(() => 1),
      group: bundle.marks.map((_, i) => i),
      row: hasSingleRows && !hasMembers ? bundle.marks.map(m => (Number.isInteger(m.row) ? m.row! : -1)) : null,
      ...(hasMembers ? { members: bundle.marks.map(m => Array.isArray(m.members) ? m.members : (Number.isInteger(m.row) ? [m.row!] : null)) } : {}),
      columns: builtCols,
    }],
    sources,
  };

  const recordBytes = Buffer.from(JSON.stringify(record));
  const captureId = bundle.captureId ?? digest(recordBytes).slice(0, 24);
  return {
    kind: 'external-capture',
    captureId,
    ...(bundle.path ? { path: bundle.path } : {}),
    ...(mediaBytes ? { sha256: digest(mediaBytes) } : {}),
    page: bundle.page ?? 1,
    output: { ...(bundle.path ? { path: bundle.path } : {}), origin: 'gloss' },
    mediaBytes,
    recordBytes,
    provenance: 'imported',
    geometry: 'single-draw',
    geometryAligned: true,
    membership: sources.some(s => s.resource && s.key) ? 'verified-keys' : sources.length ? 'embedded-rows' : 'built-only',
  };
}
