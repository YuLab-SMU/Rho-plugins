import type { FigureColumn, FigureRecord } from './record.js';

// Deterministic mechanical visual-integrity diagnostics and Agent-only SVG fiducial overlay
// for `rho.figure/1` records.
//
// Invariants:
// - Pure, domain-agnostic geometric & data-binding verification (zero biological or dataset hardcoding).
// - Never mutates the underlying SVG used by human interactive Studio views; fiducial layers
//   are emitted only inside `<g data-rho-agent-overlay="1">` for Agent Visual Scan surfaces.

export type FigureIntegrityKind =
  | 'label-key-permutation-mismatch'
  | 'coord-clip-omission'
  | 'silent-nonfinite-drop'
  | 'cross-layer-scale-conflict';

export interface FigureIntegrityIssue {
  kind: FigureIntegrityKind;
  severity: 'error' | 'warning';
  plot: number;
  layer?: number;
  axis?: 'x' | 'y';
  count?: number;
  total?: number;
  sampleKeys?: string[];
  message: string;
}

export interface FigureIntegrityReport {
  ok: boolean;
  issues: FigureIntegrityIssue[];
  summary: string;
}

function finiteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function nonFiniteCount(col: FigureColumn | undefined): number {
  if (!col) return 0;
  let n = 0;
  for (const v of col.values) {
    if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) n++;
  }
  return n;
}

function keyValueAt(record: FigureRecord, sourceId: string | null, rowIdx: number | null): string | null {
  if (!sourceId || rowIdx === null || rowIdx === undefined) return null;
  const src = record.sources.find(s => s.id === sourceId);
  if (!src) return null;
  const keyCol = src.key ? src.columns.find(c => c.name === src.key) : src.columns[0];
  if (!keyCol) return null;
  const pos = src.index.indexOf(rowIdx);
  if (pos < 0) return null;
  const val = keyCol.values[pos];
  return val === null || val === undefined ? null : String(val);
}

/**
 * Runs 4 domain-agnostic mechanical visual integrity probes on a `rho.figure/1` record:
 * 1. `label-key-permutation-mismatch` (e.g., clustered heatmap discrete tick labels out of order vs data row keys)
 * 2. `coord-clip-omission` (valid finite data marks clipped outside axis limits)
 * 3. `silent-nonfinite-drop` (NaN/Inf/NA rows silently omitted between source and rendered marks)
 * 4. `cross-layer-scale-conflict` (unbound mapped aesthetics or scale-transform conflicts across layers)
 */
export function auditFigureIntegrity(record: FigureRecord): FigureIntegrityReport {
  const issues: FigureIntegrityIssue[] = [];
  const seen = new Set<string>();
  const push = (issue: FigureIntegrityIssue) => {
    const sig = `${issue.kind}:${issue.plot}:${issue.layer ?? ''}:${issue.axis ?? ''}:${issue.message}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    issues.push(issue);
  };

  // Probe 0: Capture explicit structural problems reported by the R/Python describer itself.
  for (const raw of record.problems ?? []) {
    const msg = String(raw ?? '').trim();
    if (!msg) continue;
    if (/mismatch|permut|reord|misalign|label.*order/i.test(msg)) {
      push({ kind: 'label-key-permutation-mismatch', severity: 'error', plot: 0, message: msg });
    } else if (/clip|outside|range|limit|truncat/i.test(msg)) {
      push({ kind: 'coord-clip-omission', severity: 'warning', plot: 0, message: msg });
    } else if (/non-?finite|missing value|removed\s+\d+\s+row|na\b|nan\b/i.test(msg)) {
      push({ kind: 'silent-nonfinite-drop', severity: 'warning', plot: 0, message: msg });
    } else if (/scale|transform|coord|conflict/i.test(msg)) {
      push({ kind: 'cross-layer-scale-conflict', severity: 'warning', plot: 0, message: msg });
    }
  }

  for (const plot of record.figure.plots ?? []) {
    const plotLayers = (record.figure.layers ?? []).filter(l => l.plot === plot.plot);

    // Probe 1: Discrete axis tick labels vs rendered scale breaks / data key order.
    for (const axis of ['x', 'y'] as const) {
      const pos = plot.positions?.[axis];
      const scale = (plot.scales ?? []).find(s => s.aesthetic === axis);
      if (pos?.discrete && Array.isArray(pos.levels) && pos.levels.length >= 3 && scale?.breaks?.length) {
        const levels = pos.levels.map(String);
        const breaks = scale.breaks.map(String);
        if (levels.length === breaks.length && new Set(levels).size === levels.length) {
          const levelSet = new Set(levels);
          const sameSet = breaks.every(b => levelSet.has(b));
          if (sameSet) {
            let mismatched = 0;
            const samples: string[] = [];
            for (let i = 0; i < levels.length; i++) {
              if (levels[i] !== breaks[i]) {
                mismatched++;
                if (samples.length < 4) samples.push(`${levels[i]}!=${breaks[i]}`);
              }
            }
            if (mismatched > 0) {
              push({
                kind: 'label-key-permutation-mismatch',
                severity: 'error',
                plot: plot.plot,
                axis,
                count: mismatched,
                total: levels.length,
                sampleKeys: samples,
                message: `Axis "${axis}" tick labels disagree with bound level order on ${mismatched}/${levels.length} positions (${samples.join(', ')})`,
              });
            }
          }
        }
      }
    }

    // Probe 2 & 3: Coordinate clipping and silent non-finite drops across layers.
    const seenTransforms = new Set<string>();
    for (const layer of plotLayers) {
      const built = record.marks[layer.layer];
      const src = layer.source ? record.sources.find(s => s.id === layer.source) : undefined;

      // Capture layer-level describer notes too.
      for (const note of layer.notes ?? []) {
        if (/mismatch|permut|misalign/i.test(note)) {
          push({ kind: 'label-key-permutation-mismatch', severity: 'error', plot: plot.plot, layer: layer.layer, message: note });
        } else if (/clip|outside|limit/i.test(note)) {
          push({ kind: 'coord-clip-omission', severity: 'warning', plot: plot.plot, layer: layer.layer, message: note });
        } else if (/non-?finite|missing|na\b|nan\b|dropped/i.test(note)) {
          push({ kind: 'silent-nonfinite-drop', severity: 'warning', plot: plot.plot, layer: layer.layer, message: note });
        }
      }

      // Probe 2: Continuous coordinate range clipping against source/built coordinates.
      for (const axis of ['x', 'y'] as const) {
        const pos = plot.positions?.[axis];
        if (!pos || pos.discrete || !Array.isArray(pos.range) || pos.range.length < 2) continue;
        const lo = Number(pos.range[0]), hi = Number(pos.range[1]);
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) continue;
        const eps = (hi - lo) * 1e-6;

        const mappedColName = layer.mapping?.[axis];
        const builtCol = built?.columns.find(c => c.name === axis);
        const srcCol = mappedColName && src ? src.columns.find(c => c.name === mappedColName) : undefined;
        const targetCol = srcCol ?? builtCol;
        if (!targetCol) continue;

        let clipped = 0;
        const sampleKeys: string[] = [];
        for (let i = 0; i < targetCol.values.length; i++) {
          const v = finiteNumber(targetCol.values[i]);
          if (v === null) continue;
          if (v < lo - eps || v > hi + eps) {
            clipped++;
            if (sampleKeys.length < 4) {
              const rowIdx = srcCol ? (src!.index[i] ?? i) : (built?.row?.[i] ?? i);
              const key = keyValueAt(record, layer.source, rowIdx) ?? `row#${rowIdx}`;
              sampleKeys.push(`${key}(${axis}=${Number(v.toPrecision(4))})`);
            }
          }
        }
        if (clipped > 0) {
          push({
            kind: 'coord-clip-omission',
            severity: 'warning',
            plot: plot.plot,
            layer: layer.layer,
            axis,
            count: clipped,
            total: targetCol.values.length,
            sampleKeys,
            message: `${clipped} finite mark(s) lie outside ${axis} range [${Number(lo.toPrecision(4))}, ${Number(hi.toPrecision(4))}] (${sampleKeys.join(', ')})`,
          });
        }
      }

      // Probe 3: Silent non-finite drops between bound source and built layer marks.
      if (src && layer.bound === 'mark' && src.rows > layer.marks) {
        const dropped = src.rows - layer.marks;
        const mappedCols = Object.values(layer.mapping ?? {});
        const nfTotal = mappedCols.reduce((acc, name) => acc + nonFiniteCount(src.columns.find(c => c.name === name)), 0);
        if (nfTotal > 0 || dropped > 0) {
          push({
            kind: 'silent-nonfinite-drop',
            severity: 'warning',
            plot: plot.plot,
            layer: layer.layer,
            count: dropped,
            total: src.rows,
            message: `Layer ${layer.layer} (${layer.geom}) rendered ${layer.marks}/${src.rows} source rows (${dropped} omitted${nfTotal > 0 ? `, ${nfTotal} non-finite cell(s)` : ''})`,
          });
        }
      }

      // Probe 4: Unbound mapped aesthetics or conflicting layer coordinate transforms.
      if (layer.unbound?.length) {
        push({
          kind: 'cross-layer-scale-conflict',
          severity: 'warning',
          plot: plot.plot,
          layer: layer.layer,
          message: `Layer ${layer.layer} (${layer.geom}) has unbound aesthetics: ${layer.unbound.join(', ')}`,
        });
      }
      if (layer.position && layer.stat) {
        const tf = `${layer.geom}:${layer.stat}:${layer.position}`;
        if (/log|sqrt|reverse/i.test(plot.coord ?? '')) seenTransforms.add(plot.coord);
        if (tf.includes('log')) seenTransforms.add(tf);
      }
    }
    if (seenTransforms.size > 1) {
      push({
        kind: 'cross-layer-scale-conflict',
        severity: 'warning',
        plot: plot.plot,
        message: `Multiple coordinate/scale transforms active in plot ${plot.plot}: ${[...seenTransforms].join(', ')}`,
      });
    }
  }

  const summary = issues.length === 0
    ? 'No mechanical visual integrity issues detected.'
    : `${issues.length} visual integrity alert(s): ${issues.slice(0, 3).map(i => `[${i.kind}] ${i.message}`).join('; ')}`;

  return { ok: issues.length === 0, issues, summary };
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function parseSvgDims(svg: string): { width: number; height: number } {
  const tag = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? '';
  const vb = /\bviewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
  if (vb) {
    const w = Number(vb[1]), h = Number(vb[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: w, height: h };
  }
  const wAttr = /\bwidth\s*=\s*["']\s*([\d.]+)/i.exec(tag);
  const hAttr = /\bheight\s*=\s*["']\s*([\d.]+)/i.exec(tag);
  const w = wAttr ? Number(wAttr[1]) : 800;
  const h = hAttr ? Number(hAttr[1]) : 600;
  return {
    width: Number.isFinite(w) && w > 0 ? w : 800,
    height: Number.isFinite(h) && h > 0 ? h : 600,
  };
}

/**
 * Injects an Agent-only SVG fiducial & diagnostic overlay (`<g data-rho-agent-overlay="1">`)
 * directly into a `rho.figure/1` SVG copy without altering the interactive human canvas.
 */
export function injectAgentFiducialOverlay(
  svg: string,
  issues: readonly FigureIntegrityIssue[],
  options: { grid?: boolean; badgePrefix?: string; pinnedKeys?: readonly string[] } = {},
): string {
  const closeIdx = svg.lastIndexOf('</svg>');
  if (closeIdx < 0) return svg;
  const { width, height } = parseSvgDims(svg);
  const parts: string[] = ['<g data-rho-agent-overlay="1" pointer-events="none">'];

  // 1. Faint normalized 4x4 [A1..D4] fiducial sector grid for unambiguous VLM spatial grounding.
  if (options.grid !== false) {
    const cols = ['A', 'B', 'C', 'D'];
    for (let i = 1; i < 4; i++) {
      const x = ((width * i) / 4).toFixed(1);
      const y = ((height * i) / 4).toFixed(1);
      parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#0ea5e9" stroke-opacity="0.22" stroke-width="1" stroke-dasharray="4 4"/>`);
      parts.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#0ea5e9" stroke-opacity="0.22" stroke-width="1" stroke-dasharray="4 4"/>`);
    }
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const lx = ((width * c) / 4 + 6).toFixed(1);
        const ly = ((height * r) / 4 + 14).toFixed(1);
        parts.push(`<text x="${lx}" y="${ly}" font-family="ui-monospace,monospace" font-size="10" font-weight="700" fill="#0284c7" fill-opacity="0.55">${cols[c]}${r + 1}</text>`);
      }
    }
  }

  // 2. Top-bar mechanical integrity alert badges & pinned entity callouts.
  const badges: Array<{ bg: string; text: string }> = [];
  if (options.badgePrefix) {
    badges.push({ bg: '#0f172a', text: options.badgePrefix });
  }
  for (const iss of issues.slice(0, 3)) {
    const tag = iss.kind === 'label-key-permutation-mismatch' ? '!LABEL_MISMATCH'
      : iss.kind === 'coord-clip-omission' ? '!AXIS_CLIP'
      : iss.kind === 'silent-nonfinite-drop' ? '!NONFINITE_DROP'
      : '!SCALE_CONFLICT';
    badges.push({
      bg: iss.severity === 'error' ? '#dc2626' : '#d97706',
      text: `${tag}: ${iss.message.slice(0, 68)}`,
    });
  }
  if (options.pinnedKeys?.length) {
    badges.push({ bg: '#7c3aed', text: `★ PINNED: ${options.pinnedKeys.slice(0, 3).join(', ')}` });
  }

  let curY = 8;
  for (const b of badges) {
    const textW = Math.min(width - 20, Math.max(96, b.text.length * 6.4 + 16));
    parts.push(`<rect x="8" y="${curY}" width="${textW.toFixed(1)}" height="20" rx="4" fill="${b.bg}" fill-opacity="0.90"/>`);
    parts.push(`<text x="15" y="${curY + 14}" font-family="ui-monospace,monospace" font-size="11" font-weight="700" fill="#ffffff">${escapeXml(b.text)}</text>`);
    curY += 24;
  }

  parts.push('</g>');
  return svg.slice(0, closeIdx) + parts.join('\n') + svg.slice(closeIdx);
}
