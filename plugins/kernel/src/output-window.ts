import type { CellRecord, Output } from './kernel-types.js';
import type { KernelLimits } from './kernel-limits.js';

type Printed = Exclude<Output, { kind: 'plot' }>;
const length = new WeakMap<Printed, number>();
function size(row: Printed) {
  let n = length.get(row);
  if (n === undefined) { n = Buffer.byteLength(row.text); length.set(row, n); }
  return n;
}
function piece(row: Printed, text: string, offset?: number): Printed {
  return { kind: row.kind, text, ...(offset === undefined ? {} : { offset }) };
}
// Keep a real Unicode boundary. U+FFFD itself may be valid output.
function prefix(row: Printed, room: number) {
  if (room >= size(row)) return row;
  const b = Buffer.from(row.text);
  while (room > 0 && (b[room]! & 0xc0) === 0x80) --room;
  return piece(row, b.toString('utf8', 0, room));
}
function suffix(row: Printed, start: number, offset: number) {
  if (!start) { row.offset = offset; return row; }
  const b = Buffer.from(row.text);
  while (start < b.length && (b[start]! & 0xc0) === 0x80) ++start;
  return piece(row, b.toString('utf8', start), offset + start);
}

// Append in runner order. Only the first overflow divides the head. A
// moving start offset keeps the tail current without joining every output.
export function appendOutput(cell: CellRecord, kind: Printed['kind'], text: string, limits: KernelLimits) {
  if (!text) return;
  const bytes = Buffer.byteLength(text), previous = cell.bytes;
  const cap = cell.outputRetention === 'extended' ? limits.maxSavedOutputBytes : limits.maxOutputBytes;
  const segments = limits.maxOutputSegments;
  const last = cell.outputs.at(-1);
  cell.bytes += bytes;
  cell.kept += bytes;
  if (last?.kind === kind && (!cell.cut || last.offset !== undefined && size(last) + bytes < 8192)) {
    length.set(last, size(last) + bytes);
    last.text += text;
  } else cell.outputs.push({ kind, text, ...(cell.cut ? { offset: previous } : {}) });
  if (!cell.cut && cell.kept <= cap && cell.outputs.length <= segments) return;
  const half = Math.floor(cap / 2), rows = Math.floor(segments / 2);
  if (!cell.outputRange) {
    const split: Output[] = [];
    let head = 0, pos = 0, used = 0;
    for (const row of cell.outputs) {
      if (row.kind === 'plot') { split.push(row); continue; }
      const end = pos + size(row);
      if (pos < half && used++ < rows) {
        const kept = prefix(row, half - pos);
        if (kept.text) { split.push(kept); head += size(kept); }
      }
      const start = Math.max(pos, head, cell.bytes - (cap - half));
      if (start < end) {
        const kept = suffix(row, start - pos, pos);
        if (kept.text) split.push(kept);
      }
      pos = end;
    }
    cell.outputs = split;
    cell.outputRange = { headBytes: head, tailStart: cell.bytes, tailBytes: 0 };
    cell.cut = true;
  }
  const range = cell.outputRange;
  const low = cell.bytes - (cap - half);
  // Keep plot positions even when printed lines on both sides have gone.
  let kept = 0, start = cell.bytes, trim = -1;
  for (let i = cell.outputs.length - 1; i >= 0; --i) {
    const row = cell.outputs[i]!;
    if (row.kind === 'plot') continue;
    if (row.offset === undefined) break;
    if (kept >= segments - rows || row.offset + size(row) <= low) { trim = i; break; }
    if (row.offset < low) {
      const remaining = suffix(row, low - row.offset, row.offset);
      if (!remaining.text) { trim = i; break; }
      cell.outputs[i] = remaining;
    }
    start = (cell.outputs[i] as Printed).offset!;
    ++kept;
  }
  if (trim >= 0) cell.outputs = cell.outputs.filter((r, i) => i > trim || r.kind === 'plot' || r.offset === undefined);
  range.tailStart = start;
  range.tailBytes = cell.bytes - start;
  cell.kept = range.headBytes + range.tailBytes;
}
