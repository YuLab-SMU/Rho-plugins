import { compareParsedNumeric, formatCanonicalNumeric, parseExactNumeric } from '@rho-workspace/plugin-contracts/numeric';
import { formatLabel, presentationText, uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { diffTableSnapshots, type ColumnTransitionSummary, type TableSnapshotDiff } from './profile-diff.js';

const labelText = (source: string, ...values: unknown[]): string => formatLabel(presentationText(source), values);

type Ref = { id: string; version: string };
interface Client {
  call(method: string, input: any): Promise<any>;
}

const compareStyles = `
.rho-comparison{padding:14px 16px;font:13px/1.5 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);color:var(--color-ink,#202927);background:var(--color-surface,#fff);height:100%;overflow:auto;box-sizing:border-box}
.rho-comparison-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:0 0 10px}
.rho-comparison-head h3{margin:0;font-size:15px;font-weight:650}
.rho-comparison-meta{margin:0 0 10px;color:var(--color-muted,#596560);font-size:12.5px;display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px}
.rho-comparison-controls{display:flex;align-items:center;flex-wrap:wrap;gap:8px 14px;margin:0 0 10px;font-size:12.5px}
.rho-comparison-controls label{display:inline-flex;flex-direction:row;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;width:auto}
.rho-comparison-controls input[type=checkbox]{width:auto;height:auto;min-width:0;margin:0;padding:0;flex:none;accent-color:var(--color-accent,#1e6b52)}
.rho-comparison-controls select{width:auto;flex:none;font:inherit;padding:2px 6px;border-radius:5px;border:1px solid var(--color-control-border,#cfd6d2);background:var(--color-surface,#fff);color:var(--color-ink,#202927)}
.rho-comparison-btn{border:1px solid var(--color-control-border,#cfd6d2);border-radius:6px;background:var(--color-surface,#fff);color:var(--color-ink,#202927);font:500 12px/1.3 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);padding:4px 10px;cursor:pointer}
.rho-comparison-btn:hover{background:var(--color-hover,#eef2ef)}
.rho-comparison-btn:disabled{opacity:.45;cursor:default}
.rho-comparison .review-fields{display:flex;flex-wrap:wrap;gap:6px 12px;margin:8px 0}
.rho-comparison .review-table-scroll{overflow:auto;border:1px solid var(--color-hairline,#e1e6e3);border-radius:8px;margin:8px 0}
.rho-comparison table{border-collapse:collapse;width:100%;font-size:12.5px;font-variant-numeric:tabular-nums}
.rho-comparison th,.rho-comparison td{padding:6px 10px;border-bottom:1px solid var(--color-divider,#edf0ee);border-right:1px solid var(--color-divider,#edf0ee);text-align:left;white-space:nowrap}
.rho-comparison th.num,.rho-comparison td.num{text-align:right}
.rho-comparison thead th{background:var(--color-well,#f3f5f5);font-weight:600;color:var(--color-muted,#596560)}
.rho-comparison tbody tr[data-changed="true"]{background:color-mix(in srgb,var(--color-warn,#d97706) 9%,transparent)}
.rho-comparison tbody tr[data-changed="true"] td.rho-diff-delta{font-weight:650;color:var(--color-warn-ink,var(--color-amber-text,var(--color-warn,#92400e)))}
.rho-comparison .rho-diff-badge{display:inline-block;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:600}
.rho-comparison .rho-diff-badge.changed{background:color-mix(in srgb,var(--color-warn,#d97706) 16%,transparent);color:var(--color-warn-ink,var(--color-amber-text,var(--color-warn,#92400e)))}
.rho-comparison .rho-diff-badge.added{background:color-mix(in srgb,var(--color-accent,#1e6b52) 15%,transparent);color:var(--color-accent-strong,#164e3c)}
.rho-comparison .rho-diff-badge.removed{background:color-mix(in srgb,var(--color-failed,#b91c1c) 15%,transparent);color:var(--color-failed,#b91c1c)}
.rho-comparison .rho-diff-badge.same{color:var(--color-muted,#596560)}
.rho-comparison .rho-stacked-diff :is(th,td){padding:5px 4px;white-space:normal;overflow-wrap:anywhere;border-right:0;text-align:right}
.rho-comparison .rho-stacked-diff :is(th,td):first-child{text-align:left}
.rho-comparison .rho-stacked-diff td:is(.num,.rho-diff-delta){white-space:nowrap}
.rho-comparison .rho-stacked-diff th[scope=rowgroup]{background:var(--color-well,#f3f5f5);text-align:left}
.rho-comparison .rho-stacked-diff th[scope=row]{font-weight:500}
.rho-comparison .rho-stacked-diff th[scope=rowgroup] span{margin-left:8px}
.rho-comparison-schema{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;padding:7px 10px;margin:0 0 10px;border:1px solid var(--color-hairline,#e1e6e3);border-radius:7px;background:var(--color-well,#f3f5f5);font-size:12.5px}
.rho-comparison-schema code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;padding:1px 5px;border-radius:4px;background:var(--color-surface,#fff);border:1px solid var(--color-divider,#edf0ee)}
.rho-comparison th.rho-col-added{background:color-mix(in srgb,var(--color-accent,#1e6b52) 12%,var(--color-well,#f3f5f5));color:var(--color-accent-strong,#164e3c)}
.rho-comparison th.rho-col-removed{background:color-mix(in srgb,var(--color-failed,#b91c1c) 12%,var(--color-well,#f3f5f5));color:var(--color-failed,#b91c1c)}
.rho-comparison td.rho-col-added{background:color-mix(in srgb,var(--color-accent,#1e6b52) 5%,transparent)}
.rho-comparison td.rho-col-removed{background:color-mix(in srgb,var(--color-failed,#b91c1c) 5%,transparent);color:var(--color-muted,#596560)}
`;
let compareStylesInjected = false;
function ensureCompareStyles() {
  if (compareStylesInjected || typeof document === 'undefined') return;
  compareStylesInjected = true;
  const style = document.createElement('style');
  style.dataset.owner = 'rho-plugins.tables.compare';
  style.textContent = compareStyles;
  document.head.append(style);
}

const LEXICAL_PREVIEW_LIMIT = 500;

function isExactNumberCell(v: unknown): boolean {
  if (typeof v !== 'number' && typeof v !== 'string') return false;
  return parseExactNumeric(v).kind === 'number';
}

function fmtCell(v: unknown): string {
  if (v === null || v === undefined) return uiText("Missing value");
  if (typeof v === 'number') {
    const clean = v === 0 ? 0 : v;
    return Number.isInteger(clean) ? String(clean) : Number(clean.toPrecision(7)).toString();
  }
  return String(v);
}

function fmtDelta(v: unknown): string {
  if (v === null || v === undefined || v === 0) return '—';
  if (typeof v === 'number') {
    const clean = v === 0 ? 0 : v;
    const text = Number.isInteger(clean) ? String(clean) : Number(clean.toPrecision(6)).toString();
    return clean > 0 ? `+${text}` : text;
  }
  return String(v);
}

function formatRange(min: string | null, max: string | null): string {
  if (min === null && max === null) return '—';
  return min === max ? String(min) : `${min ?? '—'} .. ${max ?? '—'}`;
}

function fallbackExplanation(diff: TableSnapshotDiff): string {
  switch (diff.keyFallbackReason) {
    case 'truncated': return labelText("Preview truncated at {0} rows; key inference disabled.", LEXICAL_PREVIEW_LIMIT);
    case 'multiple-candidates': return labelText("Multiple unique key candidates ({0}); select a key to compare rows.", diff.candidateKeys.join(', '));
    case 'no-key-overlap': return labelText("No overlapping keys between versions; showing column distributions.");
    case 'duplicate-key': case 'empty-key': case 'missing-key-column':
      return labelText("Selected key has duplicate or empty values; showing column distributions.");
    default: return labelText("No shared unique key column; showing column distributions.");
  }
}

function buildKeyedLexicalRows(
  a: any,
  b: any,
  keyCol: string,
  cols: string[],
  addedCols: string[],
  removedCols: string[],
) {
  const leftMap = new Map<string, Record<string, unknown>>();
  const rightMap = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  for (const row of (a.rows ?? []) as Record<string, unknown>[]) {
    const k = String(row[keyCol]);
    leftMap.set(k, row);
    order.push(k);
  }
  for (const row of (b.rows ?? []) as Record<string, unknown>[]) {
    const k = String(row[keyCol]);
    rightMap.set(k, row);
    if (!leftMap.has(k)) order.push(k);
  }
  let changed = 0, added = 0, removed = 0;
  const rows = order.map(key => {
    const l = leftMap.get(key), r = rightMap.get(key);
    const entry: Record<string, any> = { key, left_present: !!l, right_present: !!r, changed: false };
    if (!l) { added++; entry.changed = true; }
    else if (!r) { removed++; entry.changed = true; }
    addedCols.forEach((col, i) => { entry['added_' + i] = r ? (r[col] ?? null) : null; });
    removedCols.forEach((col, i) => { entry['removed_' + i] = l ? (l[col] ?? null) : null; });
    cols.forEach((col, i) => {
      const lv = l ? l[col] : null;
      const rv = r ? r[col] : null;
      entry['before_' + i] = lv ?? null;
      entry['after_' + i] = rv ?? null;
      const lp = parseExactNumeric(lv as string | number | null | undefined);
      const rp = parseExactNumeric(rv as string | number | null | undefined);
      if (lp.kind === 'number' && rp.kind === 'number') {
        const cmp = compareParsedNumeric(lp, rp);
        if (cmp === 0) {
          entry['delta_' + i] = 0;
        } else {
          const d = Number(formatCanonicalNumeric(rp)) - Number(formatCanonicalNumeric(lp));
          entry['delta_' + i] = Number.isFinite(d) && d !== 0 ? d : '≠';
          entry.changed = true;
        }
      } else if (lp.kind === 'missing' && rp.kind === 'missing') {
        entry['delta_' + i] = null;
      } else {
        const same = String(lv ?? '') === String(rv ?? '');
        entry['delta_' + i] = same ? null : (l && r ? '≠' : null);
        if (!same && l && r) entry.changed = true;
      }
    });
    if (l && r && entry.changed) changed++;
    return entry;
  });
  return { rows, coverage: { changed, added, removed, total: rows.length } };
}

function DistributionSummaryTable({ transitions }: { transitions: ColumnTransitionSummary[] }) {
  if (!transitions.length) return null;
  return (
    <div className="review-table-scroll">
      <table>
        <thead>
          <tr>
            <th>{uiText("Column")}</th>
            <th>{labelText("Valid / Missing")}</th>
            <th>{labelText("Non-zero / Zero")}</th>
            <th>{labelText("Min – Max")}</th>
            <th>{labelText("Median")}</th>
          </tr>
        </thead>
        <tbody>
          {transitions.map(t => {
            const d = t.distribution;
            const oldNz = t.oldStats.posCount + t.oldStats.negCount;
            const newNz = t.newStats.posCount + t.newStats.negCount;
            const flagged = d.allNonZeroCollapsedToZero || d.missingnessIncreased || d.signDistributionShift !== 'none' || d.rangeChanged;
            return (
              <tr key={t.column} data-changed={String(flagged)}>
                <th>{t.column}</th>
                <td>
                  {t.oldStats.validCount}/{t.oldStats.missingCount} → {t.newStats.validCount}/{t.newStats.missingCount}
                  {d.missingnessIncreased && (
                    <> <span className="rho-diff-badge changed">{labelText("Missingness +{0}", d.missingDelta)}</span></>
                  )}
                </td>
                <td>
                  {t.oldStats.numericCount > 0 || t.newStats.numericCount > 0
                    ? `${oldNz}/${t.oldStats.zeroCount} → ${newNz}/${t.newStats.zeroCount}`
                    : '—'}
                  {d.allNonZeroCollapsedToZero && (
                    <> <span className="rho-diff-badge removed">{labelText("Collapsed to 0")}</span></>
                  )}
                  {d.signDistributionShift !== 'none' && (
                    <> <span className="rho-diff-badge changed">{labelText("Sign shift")}</span></>
                  )}
                </td>
                <td>{formatRange(d.minOld, d.maxOld)} → {formatRange(d.minNew, d.maxNew)}</td>
                <td>{d.medianOld ?? '—'} → {d.medianNew ?? '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function rowBadge(row: { left_present: boolean; right_present: boolean; changed: boolean }) {
  const status = !row.left_present ? 'added' : !row.right_present ? 'removed' : row.changed ? 'changed' : 'same';
  const label = status === 'added' ? uiText("Added") : status === 'removed' ? uiText("Removed") : status === 'changed' ? uiText("Changed") : uiText("Same");
  return <span className={'rho-diff-badge ' + status}>{label}</span>;
}

function KeyedDiffTable({
  keyHeader,
  displayedRows,
  indexedCols,
  schema,
}: {
  keyHeader: string;
  displayedRows: any[];
  indexedCols: Array<{ name: string; idx: number }>;
  schema: { added: string[]; removed: string[] };
}) {
  const { added: addedCols, removed: removedCols } = schema;
  const container = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const element = container.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([size]) => {
      if (size) setNarrow(size.contentRect.width < 560);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Keep the row key in view while reading adjacent before/after values.
  // Added and removed fields still need the wide table's separate schema columns.
  if (narrow && !addedCols.length && !removedCols.length && indexedCols.length > 0) {
    return <div className="review-table-scroll" ref={container}>
      <table className="rho-stacked-diff">
        <thead><tr>
          <th scope="col">{uiText("Column")}</th><th scope="col">{uiText("Before")}</th>
          <th scope="col">{uiText("After")}</th><th scope="col">{uiText("Change")}</th>
        </tr></thead>
        {displayedRows.map(row => {
          return <tbody key={row.key}>
            <tr><th scope="rowgroup" colSpan={4}>{keyHeader} · {row.key}
              {rowBadge(row)}
            </th></tr>
            {indexedCols.map(({ name, idx }) =>
              <tr key={name} data-changed={Boolean(row.changed || !row.left_present || !row.right_present)}>
                <th scope="row">{name}</th>
                <td className={isExactNumberCell(row['before_' + idx]) ? 'num' : undefined}>
                  {row.left_present ? fmtCell(row['before_' + idx]) : uiText("No row")}
                </td>
                <td className={isExactNumberCell(row['after_' + idx]) ? 'num' : undefined}>
                  {row.right_present ? fmtCell(row['after_' + idx]) : uiText("No row")}
                </td>
                <td className="rho-diff-delta">{fmtDelta(row['delta_' + idx])}</td>
              </tr>)}
          </tbody>;
        })}
      </table>
    </div>;
  }
  return (
    <div className="review-table-scroll" ref={container}>
      <table>
        <thead>
          <tr>
            <th>{keyHeader}</th>
            <th>{uiText("Row")}</th>
            {addedCols.map((name, i) => {
              const isNum = displayedRows.some(r => isExactNumberCell(r['added_' + i]));
              return (
                <th key={'add-h-' + name} className={'rho-col-added' + (isNum ? ' num' : '')}>
                  {name} <span className="rho-diff-badge added">{uiText("Added")}</span>
                </th>
              );
            })}
            {removedCols.map((name, i) => {
              const isNum = displayedRows.some(r => isExactNumberCell(r['removed_' + i]));
              return (
                <th key={'rem-h-' + name} className={'rho-col-removed' + (isNum ? ' num' : '')}>
                  {name} <span className="rho-diff-badge removed">{uiText("Removed")}</span>
                </th>
              );
            })}
            {indexedCols.map(c => <th key={c.name} colSpan={3}>{c.name}</th>)}
          </tr>
          <tr>
            <th /><th />
            {addedCols.map((name, i) => {
              const isNum = displayedRows.some(r => isExactNumberCell(r['added_' + i]));
              return <th key={'add-sub-' + name} className={'rho-col-added' + (isNum ? ' num' : '')}>{uiText("After")}</th>;
            })}
            {removedCols.map((name, i) => {
              const isNum = displayedRows.some(r => isExactNumberCell(r['removed_' + i]));
              return <th key={'rem-sub-' + name} className={'rho-col-removed' + (isNum ? ' num' : '')}>{uiText("Before")}</th>;
            })}
            {indexedCols.map(c => {
              const isNum = displayedRows.some(r => isExactNumberCell(r['before_' + c.idx]) || isExactNumberCell(r['after_' + c.idx]));
              return (
                <Fragment key={c.name}>
                  <th className={isNum ? 'num' : undefined}>{uiText("Before")}</th>
                  <th className={isNum ? 'num' : undefined}>{uiText("After")}</th>
                  <th className={isNum ? 'num' : undefined}>{uiText("Change")}</th>
                </Fragment>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {displayedRows.map((row: any) => {
            return (
              <tr key={row.key} data-changed={String(Boolean(row.changed || !row.left_present || !row.right_present))}>
                <th>{row.key}</th>
                <td>{rowBadge(row)}</td>
                {addedCols.map((name, i) => {
                  const val = row['added_' + i];
                  return (
                    <td key={'add-c-' + name} className={'rho-col-added' + (isExactNumberCell(val) ? ' num' : '')}>
                      {row.right_present ? fmtCell(val) : uiText("No row")}
                    </td>
                  );
                })}
                {removedCols.map((name, i) => {
                  const val = row['removed_' + i];
                  return (
                    <td key={'rem-c-' + name} className={'rho-col-removed' + (isExactNumberCell(val) ? ' num' : '')}>
                      {row.left_present ? fmtCell(val) : uiText("No row")}
                    </td>
                  );
                })}
                {indexedCols.map(c => {
                  const bv = row['before_' + c.idx], av = row['after_' + c.idx], dv = row['delta_' + c.idx];
                  return (
                    <Fragment key={c.name}>
                      <td className={isExactNumberCell(bv) ? 'num' : undefined}>{row.left_present ? fmtCell(bv) : uiText("No row")}</td>
                      <td className={isExactNumberCell(av) ? 'num' : undefined}>{row.right_present ? fmtCell(av) : uiText("No row")}</td>
                      <td className={'rho-diff-delta' + (isExactNumberCell(dv) ? ' num' : '')}>{fmtDelta(dv)}</td>
                    </Fragment>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function TableComparison({
  client, projectId, left, right, autoRun = false, leftLabel, rightLabel, onClose, renderFooter,
}: {
  client: Client; projectId: string; left: Ref; right: Ref;
  autoRun?: boolean; leftLabel?: string; rightLabel?: string; onClose?: () => void;
  /** The displayed common key, or null for a distribution or unmatched key names. */
  renderFooter?: (match: { rowKey: string | null; canChoose: boolean }) => ReactNode;
}) {
  ensureCompareStyles();
  const [a, setA] = useState<any>(null), [b, setB] = useState<any>(null);
  const [fields, setFields] = useState<string[]>([]), [applied, setApplied] = useState<string[]>([]);
  const [page, setPage] = useState<any>(null), [error, setError] = useState('');
  const [ref, setRef] = useState<Ref | null>(null), [offset, setOffset] = useState(0);
  const [changedOnly, setChangedOnly] = useState(true), [selectedKey, setSelectedKey] = useState<string>('');

  const declaredKeyed = Boolean(a?.entityKey && b?.entityKey);

  useEffect(() => {
    let active = true;
    setPage(null);
    setRef(null);
    setError('');
    setSelectedKey('');
    Promise.all([
      client.call('data.page', { projectId, resource: left, offset: 0, limit: LEXICAL_PREVIEW_LIMIT }),
      client.call('data.page', { projectId, resource: right, offset: 0, limit: LEXICAL_PREVIEW_LIMIT }),
    ]).then(
      async ([x, y]) => {
        if (!active) return;
        setA(x);
        setB(y);
        if (x.entityKey && y.entityKey) {
          const numeric = x.columns
            .filter((c: any) => c.type === 'number' && y.columns.some((d: any) => d.name === c.name && d.type === 'number'))
            .slice(0, 16)
            .map((c: any) => c.name);
          setFields(numeric);
          if (autoRun && numeric.length > 0) {
            try {
              const r = await client.call('data.compare', {
                projectId, left, right,
                options: {
                  leftKey: x.entityKey, rightKey: y.entityKey, leftNamespace: x.namespace, rightNamespace: y.namespace,
                  mapping: 'equal-string', join: 'full',
                  fields: numeric.map((name: string) => ({ leftField: name, rightField: name })),
                },
              });
              if (!active) return;
              const captured = { id: r.id, version: r.version };
              setRef(captured);
              setApplied([...numeric]);
              setOffset(0);
              const diffPage = await client.call('data.page', { projectId, resource: captured, offset: 0, limit: 100 });
              if (active) setPage(diffPage);
            } catch (e: any) {
              if (active) setError(e?.message ?? uiText("Comparison could not be computed."));
            }
          }
        } else {
          const sharedNames: string[] = (x.columns ?? [])
            .map((c: any) => String(c.name))
            .filter((name: string) => (y.columns ?? []).some((d: any) => d.name === name));
          setFields(sharedNames.slice(0, 16));
          setApplied(sharedNames.slice(0, 16));
        }
      },
      (e) => active && setError(e.message),
    );
    return () => { active = false; };
  }, [client, projectId, left.id, left.version, right.id, right.version, autoRun]);

  // Pure kernel diff for undeclared/lexical tables: never guesses a key from a 500-row prefix or multiple candidates.
  const kernelDiff = useMemo<TableSnapshotDiff | null>(() => {
    if (!a || !b || declaredKeyed) return null;
    return diffTableSnapshots(
      { columns: a.columns ?? [], rows: a.rows ?? [], truncated: Boolean(a.more), truncatedReason: a.more ? 'rows' : undefined, totalRows: a.total },
      { columns: b.columns ?? [], rows: b.rows ?? [], truncated: Boolean(b.more), truncatedReason: b.more ? 'rows' : undefined, totalRows: b.total },
      { entityKey: selectedKey || undefined, includeRowChanges: false },
    );
  }, [a, b, declaredKeyed, selectedKey]);

  const activeLexicalKey = kernelDiff && kernelDiff.keyBasis !== 'unkeyed-distribution' && typeof kernelDiff.keyColumn === 'string'
    ? kernelDiff.keyColumn
    : '';

  const schemaDiff = useMemo((): { added: string[]; removed: string[] } => {
    if (kernelDiff) return { added: kernelDiff.addedColumns, removed: kernelDiff.removedColumns };
    if (!a || !b) return { added: [], removed: [] };
    const leftNames: string[] = (a.columns ?? []).map((c: any) => String(c.name));
    const rightNames: string[] = (b.columns ?? []).map((c: any) => String(c.name));
    const leftSet = new Set(leftNames), rightSet = new Set(rightNames);
    return { added: rightNames.filter(n => !leftSet.has(n)), removed: leftNames.filter(n => !rightSet.has(n)) };
  }, [a, b, kernelDiff]);

  const lexicalDiff = useMemo(() => {
    if (!a || !b || declaredKeyed || !activeLexicalKey) return null;
    const cols = fields.filter(f => f !== activeLexicalKey);
    const addedCols = schemaDiff.added.filter(c => c !== activeLexicalKey).slice(0, 8);
    const removedCols = schemaDiff.removed.filter(c => c !== activeLexicalKey).slice(0, 8);
    const built = buildKeyedLexicalRows(a, b, activeLexicalKey, cols, addedCols, removedCols);
    return { cols, addedCols, removedCols, rows: built.rows, coverage: built.coverage };
  }, [a, b, declaredKeyed, activeLexicalKey, fields, schemaDiff.added, schemaDiff.removed]);

  async function compare() {
    setError('');
    try {
      const r = await client.call('data.compare', {
        projectId, left, right,
        options: {
          leftKey: a.entityKey, rightKey: b.entityKey, leftNamespace: a.namespace, rightNamespace: b.namespace,
          mapping: 'equal-string', join: 'full',
          fields: fields.map(name => ({ leftField: name, rightField: name })),
        },
      });
      const captured = { id: r.id, version: r.version };
      setRef(captured);
      setApplied([...fields]);
      setOffset(0);
      setPage(await client.call('data.page', { projectId, resource: captured, offset: 0, limit: 100 }));
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function move(n: number) {
    if (!ref) return;
    try {
      setPage(await client.call('data.page', { projectId, resource: ref, offset: n, limit: 100 }));
      setOffset(n);
    } catch (e: any) {
      setError(e.message);
    }
  }

  const activeRows: any[] = declaredKeyed ? (page?.rows ?? []) : (lexicalDiff?.rows ?? []);
  const activeCols: string[] = declaredKeyed ? applied : (lexicalDiff?.cols ?? []);
  const addedCols: string[] = declaredKeyed ? [] : (lexicalDiff?.addedCols ?? []);
  const removedCols: string[] = declaredKeyed ? [] : (lexicalDiff?.removedCols ?? []);
  const hasSchemaChange = schemaDiff.added.length > 0 || schemaDiff.removed.length > 0;
  const coverage = declaredKeyed ? page?.resource?.coverage : lexicalDiff?.coverage;
  const hasAnyRowChange = Boolean(coverage && (coverage.changed > 0 || coverage.added > 0 || coverage.removed > 0));
  const displayedRows = changedOnly && hasAnyRowChange ? activeRows.filter(r => r.changed || !r.left_present || !r.right_present) : activeRows;

  const indexedCols = useMemo(() => {
    const entries = activeCols.map((name, idx) => {
      const hasColDiff = activeRows.some(row => {
        const d = row['delta_' + idx];
        if (typeof d === 'number') return d !== 0;
        return d !== null && d !== undefined && d !== 0 && d !== '';
      });
      return { name, idx, hasColDiff };
    });
    return changedOnly && hasAnyRowChange && entries.some(e => e.hasColDiff)
      ? entries.filter(e => e.hasColDiff)
      : entries;
  }, [activeCols, activeRows, changedOnly, hasAnyRowChange]);

  return (
    <><section className="rho-comparison" aria-label={uiText("Result differences")}>
      <div className="rho-comparison-head">
        <h3>{uiText("What changed")}</h3>
        {onClose && <button type="button" className="rho-comparison-btn" onClick={onClose}>{uiText("Back to table")}</button>}
      </div>
      {(leftLabel || rightLabel) && (
        <p className="rho-comparison-meta">
          <span><strong>{uiText("Before:")}</strong> {leftLabel ?? left.version.slice(0, 8)}</span>
          <span aria-hidden="true">→</span>
          <span><strong>{uiText("After:")}</strong> {rightLabel ?? right.version.slice(0, 8)}</span>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {a && b && declaredKeyed && (
        <details open={!page}>
          <summary>{uiText("Comparison fields and keys")}</summary>
          <p>{uiText("Match")} {a.entityKey} ({a.namespace}{uiText(") to")} {b.entityKey} ({b.namespace}{uiText(") by equal string keys. Include rows from both versions.")}</p>
          <div className="review-fields">
            {a.columns
              .filter((c: any) => c.type === 'number' && b.columns.some((d: any) => d.name === c.name && d.type === 'number'))
              .map((c: any) => (
                <label key={c.name}>
                  <input
                    type="checkbox"
                    checked={fields.includes(c.name)}
                    onChange={() => setFields(v => v.includes(c.name) ? v.filter(n => n !== c.name) : [...v, c.name].slice(0, 16))}
                  />
                  {c.name}
                </label>
              ))}
          </div>
          <button type="button" className="rho-comparison-btn" disabled={!fields.length} onClick={() => void compare()}>
            {uiText("Compare selected fields")}
          </button>
        </details>
      )}
      {a && b && !declaredKeyed && kernelDiff && (
        <div className="rho-comparison-controls">
          <span className={'rho-diff-badge ' + (kernelDiff.keyBasis === 'unkeyed-distribution' ? 'changed' : 'added')}>
            {kernelDiff.keyBasis === 'inferred-unique'
              ? labelText("Matched by {0} (unique key)", String(kernelDiff.keyColumn))
              : kernelDiff.keyBasis === 'registered'
                ? labelText("Matched by {0} (selected key)", String(kernelDiff.keyColumn))
                : labelText("Column distributions only")}
          </span>
          <span><strong>{uiText("Rows:")}</strong> {a.total ?? kernelDiff.rowsOld} → {b.total ?? kernelDiff.rowsNew}</span>
          {kernelDiff.candidateKeys.length > 1 && (
            <label>
              {uiText("Match key column")}
              <select
                aria-label={uiText("Match key column")}
                value={selectedKey}
                onChange={e => setSelectedKey(e.target.value)}
              >
                <option value="">{labelText("None (distributions only)")}</option>
                {kernelDiff.candidateKeys.map(col => <option key={col} value={col}>{col}</option>)}
              </select>
            </label>
          )}
          {kernelDiff.keyBasis === 'unkeyed-distribution' && (
            <span className="rho-comparison-meta" style={{ margin: 0 }}>{fallbackExplanation(kernelDiff)}</span>
          )}
        </div>
      )}
      {hasSchemaChange && (
        <div className="rho-comparison-schema" role="status">
          <strong>{uiText("Columns:")}</strong>
          {schemaDiff.added.length > 0 && (
            <span>
              <span className="rho-diff-badge added">+{schemaDiff.added.length} {uiText("added")}</span>{' '}
              {schemaDiff.added.map(name => <code key={'add-' + name}>{name}</code>)}
            </span>
          )}
          {schemaDiff.removed.length > 0 && (
            <span>
              <span className="rho-diff-badge removed">−{schemaDiff.removed.length} {uiText("removed")}</span>{' '}
              {schemaDiff.removed.map(name => <code key={'rem-' + name}>{name}</code>)}
            </span>
          )}
        </div>
      )}
      {!declaredKeyed && kernelDiff && kernelDiff.keyBasis === 'unkeyed-distribution' && (
        <DistributionSummaryTable transitions={kernelDiff.columnTransitions} />
      )}
      {coverage && (activeCols.length > 0 || addedCols.length > 0 || removedCols.length > 0) && (
        <>
          <div className="rho-comparison-controls">
            <span>
              <strong>{uiText("Rows (shared columns):")}</strong> <strong>{coverage.changed}</strong> {uiText("changed ·")} <strong>{coverage.added}</strong> {uiText("added ·")} <strong>{coverage.removed}</strong> {uiText("removed")}
            </span>
            {hasAnyRowChange && (activeRows.length > displayedRows.length || indexedCols.length < activeCols.length || !changedOnly) && (
              <label>
                <input type="checkbox" checked={changedOnly} onChange={e => setChangedOnly(e.target.checked)} />
                <span>{uiText("Changed only (")}{displayedRows.length} {uiText("of")} {activeRows.length} {uiText("rows)")}</span>
              </label>
            )}
          </div>
          <KeyedDiffTable
            keyHeader={declaredKeyed ? a.entityKey : activeLexicalKey}
            displayedRows={displayedRows}
            indexedCols={indexedCols}
            schema={{ added: addedCols, removed: removedCols }}
          />
          {declaredKeyed && page && (
            <p>
              <button type="button" className="rho-comparison-btn" disabled={!offset} onClick={() => void move(Math.max(0, offset - 100))}>
                {uiText("Previous rows")}
              </button>{' '}
              {offset + 1}–{Math.min(offset + page.rows.length, page.filtered)} {uiText("of")} {page.filtered}{' '}
              <button type="button" className="rho-comparison-btn" disabled={!page.more} onClick={() => void move(page.nextOffset)}>
                {uiText("Next rows")}
              </button>
            </p>
          )}
        </>
      )}
    </section>
    {a && b && !error && renderFooter?.({
      rowKey: declaredKeyed ? (a.entityKey === b.entityKey ? a.entityKey : null) : activeLexicalKey || null,
      canChoose: Boolean(kernelDiff && kernelDiff.candidateKeys.length > 1),
    })}
    </>
  );
}
