import * as fs from 'node:fs/promises';
import { confined, digest, requireThat } from '@rho-workspace/plugin-contracts';
import type { Cell, FigureColumn, FigureRecord } from './record.js';

// A native producer declares source rows for regions in the exact PNG it saved.
// No SVG, file references, code or managed cell identity come from the producer.
async function bounded(file: string, limit: number) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    requireThat(stat.isFile() && stat.size <= limit, 'limit', 'This file exceeds the figure map budget.');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = await handle.read(bytes, offset, stat.size - offset, offset);
      requireThat(read.bytesRead > 0, 'conflict', 'The file changed while reading it.');
      offset += read.bytesRead;
    }
    requireThat((await handle.stat()).size === stat.size, 'conflict', 'The file changed while reading it.');
    return bytes;
  } finally { await handle.close(); }
}

export async function mappedFigureWithMeta(root: string, file: string, sha256: string,
  limits: { mapBytes: number; imageBytes: number; mapMarks: number; mapColumns: number }) {
  if (!/\.png$/i.test(file)) return null;
  const sidecar = await confined(root, file + '.rho.json', true);
  const stat = await fs.lstat(sidecar).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!stat) return null;
  requireThat(stat.isFile(), 'invalid', 'The figure map must be an ordinary file.');
  const rawSidecar = await bounded(sidecar, limits.mapBytes);
  const sidecarDigest = digest(rawSidecar);
  let map;
  try { map = JSON.parse(rawSidecar.toString('utf8')); }
  catch (e) { if (e instanceof SyntaxError) requireThat(false, 'invalid', 'Invalid figure map JSON.'); throw e; }
  requireThat(map?.schema === 'rho.figure-map/1', 'invalid', 'Unknown figure map format.');
  requireThat(map.sha256 === sha256, 'conflict', 'The figure map does not match the image.');
  const image = await bounded(await confined(root, file), limits.imageBytes);
  requireThat(digest(image) === sha256, 'conflict', 'The image changed since the map was saved.');
  requireThat(image.length >= 24 && image.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452',
    'invalid', 'A figure map needs a PNG image.');
  const width = image.readUInt32BE(16), height = image.readUInt32BE(20);
  const { rows, key, source, regions, resource, namespace } = map;
  requireThat(width && height && Array.isArray(rows) && rows.length && Array.isArray(regions) && regions.length &&
    typeof source === 'string' && source.length && source.length <= 256, 'invalid', 'Name the source, rows and regions.');
  const validResource = resource && typeof resource === 'object' && typeof resource.id === 'string' && resource.id.length > 0 && typeof resource.version === 'string' && /^[a-f0-9]{64}$/.test(resource.version)
    ? { id: resource.id, version: resource.version } : undefined;
  const validNamespace = typeof namespace === 'string' && namespace.length > 0 && namespace.length <= 128 ? namespace : undefined;
  requireThat(rows.length <= limits.mapMarks && regions.length <= limits.mapMarks, 'limit', 'Too many figure map rows or regions.');
  const names = Object.keys(rows[0] ?? {});
  requireThat(names.length && names.length <= limits.mapColumns && names.every(n => n && n.length <= 256) &&
    rows.every(r => r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).length === names.length &&
      names.every(n => Object.hasOwn(r, n))), 'invalid', 'A figure map needs consistent row columns within the limit.');
  const columns: FigureColumn[] = names.map(name => {
    const values: Cell[] = rows.map(r => r[name]);
    requireThat(values.every(v => v === null || typeof v === 'boolean' || typeof v === 'string' || Number.isFinite(v)),
      'invalid', 'Figure rows must contain scalar values.');
    return { name, type: values.every(v => v === null || typeof v === 'number') ? 'number' :
      values.every(v => v === null || typeof v === 'boolean') ? 'logical' : 'text', values };
  });
  requireThat(names.includes(key) && rows.every(r => r[key] !== null && String(r[key]).length) &&
    new Set(rows.map(r => String(r[key]))).size === rows.length, 'invalid', 'The key must name each source row uniquely.');
  const row: number[] = [], group: number[] = [], boxes: string[] = [], marks: number[][] = [];
  for (const region of regions) {
    const box = region?.box, members = region?.rows;
    requireThat(Array.isArray(box) && box.length === 4 && box.every(Number.isFinite), 'invalid', 'Expected a pixel box.');
    const [x, y, w, h] = box;
    requireThat(x >= 0 && y >= 0 && w > 0 && h > 0 && x+w <= width && y+h <= height, 'invalid', 'Region outside the image.');
    requireThat(Array.isArray(members) && members.length && row.length + members.length <= limits.mapMarks &&
      new Set(members).size === members.length && members.every(i => Number.isSafeInteger(i) && i >= 0 && i < rows.length),
      'invalid', 'Region row references must be unique, within the table and within the mark budget.');
    const n = boxes.length;
    boxes.push('<rect data-rho="0.' + n + '" x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="transparent"/>');
    marks.push(members.map(i => { group.push(n); return row.push(i) - 1; }));
  }
  const record: FigureRecord = {
    schema: 'rho.figure/1', describer: 'rho.figure-map/1', geometryBasis: 'declared-boxes', geometryAligned: true, size: { width, height, units: 'px' },
    versions: {}, seconds: 0, problems: [],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height +
      '"><image width="' + width + '" height="' + height + '" href="data:image/png;base64,' +
      image.toString('base64') + '"/>' + boxes.join('') + '</svg>',
    units: [{ layer: 0, panel: 1, marks }],
    marks: [{ panel: row.map(() => 1), row, group, columns: [] }],
    sources: [{
      id: source, rows: rows.length, key, columnsTotal: names.length, index: rows.map((_, i) => i), columns,
      ...(validResource ? { resource: validResource } : {}),
      ...(validNamespace ? { namespace: validNamespace } : {}),
      basis: 'declared',
    }],
    figure: { kind: 'image', plots: [{ plot: 1, labels: {}, panels: [{ panel: 1, facets: {} }],
      facet: 'Null', coord: 'cartesian', scales: [], positions: {} }],
      layers: [{ plot: 1, layer: 1, geom: 'image', stat: 'declared', position: 'identity', source, mapping: {},
        constants: {}, marks: row.length, units: 1, bound: marks.some(m => m.length > 1) ? 'group' : 'mark',
        notes: ['Source rows were declared by the image producer.'] }] },
  };
  return { bytes: Buffer.from(JSON.stringify(record)), sidecarDigest, mediaBytes: image, sidecarBytes: rawSidecar };
}

export async function mappedFigure(root: string, file: string, sha256: string,
  limits: { mapBytes: number; imageBytes: number; mapMarks: number; mapColumns: number }) {
  return (await mappedFigureWithMeta(root, file, sha256, limits))?.bytes ?? null;
}
