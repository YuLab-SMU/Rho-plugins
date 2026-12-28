import { sortableHeader } from './ui-controls.js';
import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { cellSpan } from './ui-grid.js';
import { type IHeaderParams } from 'ag-grid-community';
import { formatCell } from './ui-card-model.js';
import { type TableColumn as Column } from './ui-shared.js';
import type { LinkedFigureSelection, TableColumnOverlay, TablePlannedColumn, TableRowDisposition } from './ui.js';

const noteOutline = 'M5 4h14a1 1 0 0 1 1 1v10l-5 5H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM15 15h5M15 15v5';
const notePlus = 'M11 8.5v5M8.5 11h5';
export const StickyMiniIcon = ({ plus = false }: { plus?: boolean }) => (
  <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round">
    <path d={noteOutline} />
    {plus && <path d={notePlus} />}
  </svg>
);
export const selectionColumnDef = {
  pinned: 'left', width: 28, minWidth: 28, maxWidth: 30, resizable: false, sortable: false,
  suppressMovable: true, suppressAutoSize: true, suppressSizeToFit: true,
  headerClass: 'rho-th rho-th-check', cellClass: 'rho-col-check',
} as const;

// Format numeric cells cleanly: long IEEE-754 decimal tails (7+ fractional digits) and scientific
// magnitudes use compact 4-significant-digit formatting by default, while preserving exact short
// decimals (<= 6 fractional digits), integers, raw tooltips, and an instant Raw precision toggle.
export function formatNumericCell(value: unknown, rawPrecision: boolean): string {
  if (rawPrecision) return String(value ?? '');
  if (typeof value === 'number') return formatCell(value);
  const raw = String(value ?? '');
  const trimmed = raw.trim();
  if (!trimmed || /^0\d+$/.test(trimmed)) return raw;
  if (/^-?\d+\.\d{7,}$/.test(trimmed) || /^-?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return formatCell(parsed);
  }
  return raw;
}

const normCell = (v: unknown) => v === null || v === undefined ? '\u0000' : typeof v === 'number' ? String(Number(v.toPrecision(8))) : String(v);
export function buildFigureMatcher(columns: Column[] | undefined, entityKey: string | null | undefined, linked: LinkedFigureSelection | null | undefined) {
  if (!columns?.length || !linked) return null;
  const tableCols = new Set(columns.map(c => c.name));
  const explicitKeyCol = linked.selectedKeys?.length
    ? (entityKey && tableCols.has(entityKey) ? entityKey : linked.keyColumn && tableCols.has(linked.keyColumn) ? linked.keyColumn : null)
    : null;
  if (explicitKeyCol && linked.selectedKeys?.length) {
    const wanted = new Set(linked.selectedKeys);
    return {
      matchCols: [explicitKeyCol],
      test: (row: Record<string, unknown>) => {
        const value = row[explicitKeyCol];
        return value !== null && value !== undefined && wanted.has(String(value));
      },
    };
  }
  if (!linked.selectedRows.length) return null;
  const sample = linked.selectedRows[0]!;
  const shared = Object.keys(sample).filter(k => tableCols.has(k));
  const useKey = entityKey && shared.includes(entityKey) ? entityKey
    : linked.keyColumn && shared.includes(linked.keyColumn) ? linked.keyColumn : null;
  if (!useKey && shared.length < 2) return null;
  const matchCols = useKey ? [useKey] : shared;
  const signatures = new Set<string>();
  for (const r of linked.selectedRows) signatures.add(matchCols.map(c => normCell(r[c])).join('\u0001'));
  return {
    matchCols,
    test: (row: Record<string, unknown>) => signatures.has(matchCols.map(c => normCell(row[c])).join('\u0001')),
  };
}

function matchDispositionFilter(row: Record<string, unknown>, f: { column: string; op: string; value?: unknown }): boolean {
  const val = row[f.column];
  if (f.op === 'isNull') return val === null || val === undefined || val === '';
  if (val === null || val === undefined) return false;
  if (f.op === 'eq') return String(val) === String(f.value ?? '');
  if (f.op === 'neq') return String(val) !== String(f.value ?? '');
  if (f.op === 'contains') return String(val).toLowerCase().includes(String(f.value ?? '').toLowerCase());
  const numVal = typeof val === 'number' ? val : Number(val);
  const numTarget = typeof f.value === 'number' ? f.value : Number(f.value);
  if (!Number.isFinite(numVal) || !Number.isFinite(numTarget)) return false;
  if (f.op === 'lt') return numVal < numTarget;
  if (f.op === 'lte') return numVal <= numTarget;
  if (f.op === 'gt') return numVal > numTarget;
  if (f.op === 'gte') return numVal >= numTarget;
  return false;
}

export function rowMatchesDisposition(
  row: Record<string, unknown>,
  disp: TableRowDisposition,
  entityKey: string | null | undefined,
): boolean {
  if (disp.entities?.length && entityKey && disp.entities.includes(String(row[entityKey] ?? ''))) return true;
  if (disp.filter) return matchDispositionFilter(row, disp.filter);
  return false;
}

export function noteButton(className: string, label: string, title: string, add: boolean, onClick: (rect: DOMRect) => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.stickyPin = 'true';
  button.className = className;
  button.title = title;
  button.setAttribute('aria-label', label);
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  for (const [key, value] of Object.entries({
    width: '12', height: '12', viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '1.85', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) icon.setAttribute(key, value);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', add ? noteOutline + notePlus : noteOutline);
  icon.append(path);
  button.append(icon);
  button.onmousedown = e => e.stopPropagation();
  button.onpointerdown = e => e.stopPropagation();
  button.onclick = e => { e.stopPropagation(); onClick(button.getBoundingClientRect()); };
  return button;
}

interface TableHeaderCellParams extends IHeaderParams {
  colName: string;
  overlay?: TableColumnOverlay;
  attachedPlans?: readonly TablePlannedColumn[];
  canAddNote?: boolean;
  onOpenColumnNote?: (column: string, rect?: DOMRect) => void;
  onAddColumnNote?: (column: string, rect?: DOMRect) => void;
  onTogglePlan?: (plan: TablePlannedColumn, rect: DOMRect) => void;
}

export class TableHeaderCell {
  private readonly gui = document.createElement('div');
  private removeSortListener?: () => void;
  getGui() { return this.gui; }

  init(params: TableHeaderCellParams) {
    const { colName, overlay, attachedPlans = [],
      canAddNote, onOpenColumnNote, onAddColumnNote, onTogglePlan } = params;
    const row = this.gui;
    this.removeSortListener = sortableHeader(row, params, colName, true);
    if (overlay?.locusLabel) {
      row.append(cellSpan('rho-th-locus-chip', '✦ ' + (overlay.shortLocus || overlay.locusLabel),
        (overlay.agentName ? overlay.agentName + ' · ' : '') + overlay.locusLabel));
    }
    if (overlay?.noteCount) {
      const label = (uiText("Open sticky note on column") + " ") + colName;
      const button = noteButton('rho-th-sticky-pin' + (overlay.hasAgentNote ? ' agent' : ' human'), label,
        overlay.notePreview || (uiText("Open sticky note on") + " ") + colName, false, rect => onOpenColumnNote?.(colName, rect));
      if (overlay.noteCount > 1) button.append(cellSpan('', String(overlay.noteCount)));
      row.append(button);
    } else if (canAddNote) {
      const label = (uiText("Stick a note on column") + " ") + colName;
      row.append(noteButton('rho-th-sticky-add', label, label, true, rect => onAddColumnNote?.(colName, rect)));
    }
    for (const plan of attachedPlans) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'rho-th-plan-chip';
      button.title = (plan.agentName ? plan.agentName + (" " + uiText("planned column:") + " ") : (uiText("Planned column:") + " ")) + plan.headerLabel;
      button.onclick = e => { e.stopPropagation(); onTogglePlan?.(plan, button.getBoundingClientRect()); };
      button.append(cellSpan('', '+ ' + plan.columnName));
      row.append(button);
    }
  }

  refresh() { return false; }
  destroy() { this.removeSortListener?.(); }
}
