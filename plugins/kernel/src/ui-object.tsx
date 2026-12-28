import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { languageNames, type Language } from './explore-code.js';
import { Icon, type IconName } from './ui-icons.js';
import { call, clock, type KernelShell, type UiClient, type UiSnapshot, type KernelOutputs } from './ui-base.js';

// One value of a live session, as its session describes it: what kind of thing it is, its facts,
// and a page of its rows, elements or parts. A part opens in place; the trail above leads back.
// The view reads the value again when the sessions change while it is shown, and once more when
// it is shown again, and says when the value it shows was read: while a cell runs, or after the
// value or its session is gone, the last reading stays, marked as such.
type Reading = KernelOutputs['kernel.inspect'];
type Described = NonNullable<Reading['object']>;
type Table = NonNullable<Described['table']>;
type Sort = { column: number; descending: boolean };
export const objectViewLimits = { rows: 50 };
const kinds: Record<Described['kind'], { icon: IconName; name: string }> = {
  table: { icon: 'table', get name() { return uiText("Table"); } }, model: { icon: 'chart', get name() { return uiText("Model"); } }, vector: { icon: 'grid', get name() { return uiText("Vector"); } },
  list: { icon: 'list', get name() { return uiText("List"); } }, function: { icon: 'code', get name() { return uiText("Function"); } }, value: { icon: 'braces', get name() { return uiText("Value"); } }, other: { icon: 'braces', get name() { return uiText("Value"); } },
};
const when = (iso: string) => clock(Date.parse(iso));

// A value of a notebook's session (notebook: its identity; none for the project's notebook).
export function ObjectView({ viewId, active = true, client, snapshot, language, name, notebook, shell, toolbar, onUse }: { viewId?: string; active?: boolean; client: UiClient; snapshot: UiSnapshot; language: Language; name: string; notebook?: string | null; shell?: KernelShell; toolbar?: (controls: ReactNode) => ReactNode; onUse?: (expression: string) => void }) {
  const projectId = snapshot.project.id, session = languageNames[language];
  const [path, setPath] = useState<number[]>([]);
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState<Sort | null>(null);
  const [reading, setReading] = useState<Reading | null>(null);
  const [kept, setKept] = useState<{ key: string; reading: Reading } | null>(null);
  const [problem, setProblem] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [busyCell, setBusyCell] = useState<{ cellId: string; number: number; startedAt: string | null } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [again, setAgain] = useState(0);
  const at = JSON.stringify(path), key = JSON.stringify([at, offset, sort]);
  // A view the shell keeps hidden behind another tab has no width, and reads nothing.
  const root = useRef<HTMLDivElement>(null), [visible, setVisible] = useState(true);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    let shown = true;
    const observer = new ResizeObserver(([entry]) => {
      const next = (entry?.contentRect.width ?? 0) > 0;
      if (next !== shown) { shown = next; setVisible(next); }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const hasRichTable = !!shell?.objectTable;
  const initialLimit = hasRichTable ? 200 : objectViewLimits.rows;
  // The sessions changed (a cell ran, a session ended): read again. A reading answered while
  // the view moved on is dropped.
  useEffect(() => {
    if (!visible) return;
    let live = true;
    call(client, 'kernel.inspect', { projectId, snapshot: true, language, ...(notebook ? { notebook } : {}), name, path, offset, limit: initialLimit, picture: true, ...(sort ? { sort } : {}) }).then(answer => {
      if (!live) return;
      setReading(answer); setProblem('');
      if (answer.state === 'shown') setKept({ key, reading: answer });
    }, error => { if (live) setProblem(error instanceof Error ? error.message : uiText("The value could not be read.")); });
    return () => { live = false; };
  }, [key, (snapshot.kernelCursor ?? snapshot.cursor), again, visible, initialLimit]);
  const readTablePage = useCallback(async (req: {
    offset: number;
    limit: number;
    sort: { column: number; descending: boolean } | null;
    filter: { column: number; op: 'eq' | 'contains' | 'lt' | 'gt' | 'isNull'; value?: string | number | boolean | null } | null;
  }) => {
    const answer = await call(client, 'kernel.inspect', {
      projectId, snapshot: true, language, ...(notebook ? { notebook } : {}), name, path,
      offset: req.offset, limit: Math.min(200, Math.max(1, req.limit)), picture: false,
      ...(req.sort ? { sort: req.sort } : {}),
      ...(req.filter ? { filter: req.filter } : {}),
    });
    setReading(prev => prev && prev.state === 'shown' && answer.state === 'shown' ? answer : answer);
    if (answer.state === 'shown' && answer.object?.table) return answer.object.table;
    if (answer.problem) throw new Error(answer.problem);
    return null;
  }, [client, projectId, language, notebook, name, at]);
  useEffect(() => {
    if ((reading?.state !== 'busy' && !reading?.runningCell) || !visible) { setBusyCell(null); return; }
    let live = true;
    call(client, 'kernel.read', { projectId, limit: 30 }).then(data => {
      if (!live) return;
      const match = data.cells.find(c => (reading.sessionId ? c.sessionId === reading.sessionId : c.language === language && (c.notebook ?? null) === (notebook ?? null)) && c.state === 'running');
      setBusyCell(match ? { cellId: match.cellId, number: match.number, startedAt: match.startedAt ?? null } : null);
    }, () => { if (live) setBusyCell(null); });
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => { live = false; clearInterval(timer); };
  }, [client, projectId, language, notebook, reading?.state, reading?.sessionId, (snapshot.kernelCursor ?? snapshot.cursor), visible]);
  const go = (next: number[]) => { setPath(next); setOffset(0); setSort(null); };
  const shown = kept && JSON.parse(kept.key)[0] === at ? kept.reading : null, object = shown?.object ?? null;
  const busyCellNum = reading?.runningCell ?? busyCell?.number ?? null;
  const busyElapsed = busyCell?.startedAt ? Math.max(0, Math.floor((nowMs - Date.parse(busyCell.startedAt)) / 1000)) : null;
  const busyElapsedLabel = busyElapsed !== null ? ` (${busyElapsed}s)` : '';
  const interruptBusy = async () => {
    if (!busyCell || interrupting) return;
    setInterrupting(true); setProblem('');
    try { await call(client, 'kernel.interrupt', { projectId, cellId: busyCell.cellId }); setAgain(n => n + 1); }
    catch (error) { setProblem(error instanceof Error ? error.message : uiText("The running cell could not be interrupted.")); }
    finally { setInterrupting(false); }
  };
  // What the newest reading says when it is not the value itself.
  const note = !reading ? null : reading.state === 'shown' ? reading.problem ?? (reading.runningCell && object ? uiText("Cell {0} is running. This is {1} as it was when the cell started.", reading.runningCell, object.expression) : null)
    : reading.state === 'busy' ? (object
      ? uiText("{0} is running{1}. This is {2} as it was after cell {3}.", busyCellNum ? uiText("Cell {0}", busyCellNum) : uiText("A cell"), busyElapsedLabel, object.expression, shown!.afterCell)
      : busyCellNum ? uiText("Cell {0} is running{1}. The value can be read when it ends.", busyCellNum, busyElapsedLabel) : reading.problem ?? uiText("A cell is running. The value shows when it ends."))
    : reading.state === 'none' ? uiText("There is no live {0} session{1}. A cell of {2} starts a new session.", session, object ? uiText("; this is {0} as it was after cell {1}, and it is gone now", object.expression, shown!.afterCell) : '', session)
    : reading.state === 'missing' ? `${reading.problem ?? name + (" " + uiText("is not in the session."))}${object ? (" " + uiText("This is it as it was after cell {0}.", shown!.afterCell)) : ''}`
    : reading.state === 'ended' ? uiText("The {0} session ended while the value was read.", session)
    : reading.problem ?? uiText("The value could not be read.");
  const restore = async () => {
    setRestoring(true); setProblem('');
    try { await call(client, 'kernel.start', { projectId, language, ...(notebook ? { notebook } : {}), restore: true }); setAgain(n => n + 1); }
    catch (error) { setProblem(error instanceof Error ? error.message : uiText("The session could not be restored.")); }
    finally { setRestoring(false); }
  };
  const trail = object?.trail ?? [];
  const missingFact = object?.kind === 'table' ? object.facts.find(f => /missing/i.test(f.label)) : undefined;
  const barControls = <><div className="ov-bar-lead" data-toolbar-lead="">
    {path.length > 0 ? <nav className="ov-trail ov-trail-inline" aria-label={uiText("Where in the value")}>
      <button className="ov-crumb" onClick={() => go([])}>{name}</button>
      {trail.map((step, i) => <span key={i}><span className="ov-sep" aria-hidden="true">›</span><button className="ov-crumb" disabled={i === trail.length - 1} onClick={() => go(path.slice(0, i + 1))}>{step.name}</button></span>)}
    </nav> : null}
    {object ? <span className="ov-bar-meta" title={(uiText("Read") + " ") + new Date(shown!.readAt).toLocaleString()}>
      <Icon name={kinds[object.kind].icon} size={13} stroke={2} />
      <strong>{object.type}</strong>
      {object.size && object.kind !== 'model' && <><span>·</span><span>{object.size}</span></>}
      {missingFact && <><span>·</span><span>{missingFact.value} {uiText("missing")}</span></>}
      <span className="ov-bar-when">· {session} {uiText("cell")} {shown!.afterCell}</span>
    </span> : <span className="ov-bar-meta">{reading ? name : uiText("Reading {0}…", name)}</span>}
  </div>
  {object && <div className="ov-bar-actions">
    {object.expression !== name && <code className="ov-expression" title={uiText("The code that reaches this value")}>{object.expression}</code>}
    {onUse && (reading?.state === 'shown' || reading?.state === 'busy') && <button className="ov-use-btn" onClick={() => onUse(object.expression)}>{uiText("Use in Notebook")}</button>}
  </div>}</>;
  const isTable = object?.kind === 'table';
  const useRichTable = isTable && !!object?.table && !!shell?.objectTable;
  const stale = !!(note && object && reading?.state !== 'shown');
  const allowUse = !!(onUse && (reading?.state === 'shown' || reading?.state === 'busy'));
  const tableRevision = shown ? `${shown.sessionId ?? ''}:${shown.afterCell}:${shown.readAt}:${at}` : at;
  return <div className={'ov' + (isTable ? ' ov-is-table' : '') + (stale ? ' stale' : '')} ref={root}>
    {!useRichTable && (toolbar ? toolbar(barControls) : <header className="ov-head">
      <nav className="ov-trail" aria-label={uiText("Where in the value")}>
        <button className="ov-crumb" disabled={!path.length} onClick={() => go([])}>{name}</button>
        {trail.map((step, i) => <span key={i}><span className="ov-sep" aria-hidden="true">›</span><button className="ov-crumb" disabled={i === trail.length - 1} onClick={() => go(path.slice(0, i + 1))}>{step.name}</button></span>)}
      </nav>
      {object && <p className="ov-meta"><Icon name={kinds[object.kind].icon} size={13} stroke={2} /><span>{kinds[object.kind].name}</span><span>{object.type}{object.size && object.kind !== 'model' ? ' · ' + object.size : ''}</span>
        <span title={(uiText("Read") + " ") + new Date(shown!.readAt).toLocaleString()}>{session} {uiText("· after cell")} {shown!.afterCell} · {when(shown!.readAt)}</span></p>}
      {object && <div className="ov-actions"><code className="ov-expression" title={uiText("The code that reaches this value")}>{object.expression}</code>
        {allowUse && <button className="secondary" onClick={() => onUse!(object.expression)}>{uiText("Use in Notebook")}</button>}</div>}
    </header>)}
    {(note || problem) && <p className={'ov-note' + (!problem && (reading?.state === 'busy' || reading?.state === 'shown') ? '' : ' problem')} role="status">{problem || note}
      {busyCell && <button type="button" className="secondary" disabled={interrupting} onClick={() => void interruptBusy()}>{interrupting ? uiText("Interrupting…") : uiText("Interrupt")}</button>}
      {reading?.state === 'none' && <button className="secondary" disabled={restoring} onClick={() => void restore()}>{restoring ? uiText("Restoring…") : uiText("Restore {0} session", session)}</button>}
      {(problem || ['timeout', 'failed', 'ended'].includes(reading?.state ?? '')) && <button className="text-button" onClick={() => setAgain(n => n + 1)}>{uiText("Read again")}</button>}</p>}
    {!object ? (!reading && !problem ? <p className="ov-empty">{uiText("Reading")} {name}…</p> : null) : useRichTable ? (
      <div className="ov-rich-table">
        {shell!.objectTable!({
          viewId,
          active: active && visible,
          language,
          name,
          expression: object.expression,
          type: object.type,
          size: object.size,
          path,
          trail,
          afterCell: shown!.afterCell,
          readAt: shown!.readAt,
          missingSummary: missingFact?.value,
          initialTable: object.table!,
          revision: tableRevision,
          readPage: readTablePage,
          toolbar,
          onTrail: go,
          onUse: allowUse ? onUse : undefined,
          stale,
        })}
      </div>
    ) : <Body object={object} client={client} projectId={projectId} cursor={(snapshot.kernelCursor ?? snapshot.cursor)} shell={shell} compactTable={!!toolbar} sort={sort} onSort={column => { setSort(s => s?.column !== column ? { column, descending: false } : !s.descending ? { column, descending: true } : null); setOffset(0); }} onPage={setOffset} onPart={index => go([...path, index])} />}
  </div>;
}

function Body({ object, client, projectId, cursor, shell, compactTable = false, sort, onSort, onPage, onPart }: { object: Described; client: UiClient; projectId: string; cursor: number; shell?: KernelShell; compactTable?: boolean; sort: Sort | null; onSort: (column: number) => void; onPage: (offset: number) => void; onPart: (index: number) => void }) {
  const facts = object.facts.length > 0 && <dl className="ov-facts">{object.facts.map((f, i) => <div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>;
  // What the value draws when R or Python renders it: interactive SemanticFigure when the figures
  // extension described its marks, with the static PNG standing in as fallback.
  const img = object.picture && <img className="ov-picture" alt={uiText("{0} as drawn", object.expression)} width={object.picture.width} height={object.picture.height} src={'data:image/png;base64,' + object.picture.data} />;
  const interactive = object.figure?.sha256 && shell?.figure
    ? <div className="ov-figure">{shell.figure({ client, projectId, file: { sha256: object.figure.sha256 }, width: object.picture?.width ?? 1008, height: object.picture?.height ?? 720, label: object.expression, name: object.expression, cursor, fallback: img ?? <div className="ov-empty">{uiText("Reading plot…")}</div> })}</div>
    : null;
  const picture = <>{interactive ?? img}
    {object.pictureProblem && <p className="ov-small">{object.pictureProblem}</p>}
    {!interactive && object.figureProblem && <p className="ov-small">{uiText("Its marks are not selectable:")} {object.figureProblem}</p>}</>;
  const text = (open: boolean) => object.text && (object.text.text || !(object.picture || object.pictureProblem)) && <Folded title={object.text.label} open={open}><pre className="ov-text">{object.text.text}</pre>{object.text.cut && <p className="ov-small">{uiText("Only the first part is shown.")}</p>}</Folded>;
  const parts = (open: boolean) => object.children && <Folded title={uiText("Parts · {0}", object.children.total)} open={open}><Parts children={object.children} onPart={onPart} onPage={object.kind === 'list' ? onPage : undefined} /></Folded>;
  if (object.kind === 'table') return <>{!compactTable && facts}{object.table && <TableSection table={object.table} sort={sort} onSort={onSort} onPage={onPage} noun={uiText("rows")} />}</>;
  if (object.kind === 'model') return <>{facts}{object.table && <TableSection title={uiText("Coefficients")} table={object.table} sort={sort} onSort={onSort} onPage={onPage} noun={uiText("terms")} plain />}{text(false)}{parts(false)}</>;
  if (object.kind === 'vector') return <>{facts}{object.table && <TableSection title={uiText("Counts")} table={object.table} noun={uiText("values")} plain />}{object.values && <Values values={object.values} onPage={onPage} />}{parts(false)}</>;
  if (object.kind === 'value') return <p className="ov-value">{object.values?.items[0]?.value}</p>;
  if (object.kind === 'list') return <>{facts}{object.children ? <Parts children={object.children} onPart={onPart} onPage={onPage} /> : text(true)}</>;
  return <>{facts}{picture}{text(true)}{parts(false)}</>;
}

function Folded({ title, open, children }: { title: string; open: boolean; children: ReactNode }) {
  return <details className="ov-fold" open={open}><summary>{title}</summary>{children}</details>;
}

function Pager({ offset, count, total, noun, onPage, step }: { offset: number; count: number; total: number; noun: string; onPage?: (offset: number) => void; step: number }) {
  if (total <= count && !offset) return null;
  return <div className="ov-pager">
    <span>{count ? `${offset + 1}–${offset + count}` : 0} {uiText("of")} {total} {noun}</span>
    {onPage && <><button className="text-button" disabled={!offset} onClick={() => onPage(Math.max(0, offset - step))}>{uiText("Previous")}</button>
      <button className="text-button" disabled={offset + count >= total} onClick={() => onPage(offset + step)}>{uiText("Next")}</button></>}
  </div>;
}

// Column names with their type and a short summary; a name sorts by it, a second time the other
// way, a third time back to the order the rows have. A table read as a result (coefficients,
// counts) shows its names alone, so that its columns fit beside each other.
function TableSection({ table, title, sort, onSort, onPage, noun, plain = false }: { table: Table; title?: string; sort?: Sort | null; onSort?: (column: number) => void; onPage?: (offset: number) => void; noun: string; plain?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); }, [table.offset, sort?.column, sort?.descending]);
  return <section className="ov-section">
    {title && <h3>{title}</h3>}
    <div className="ov-table-scroll" ref={scroller}><table className="ov-table">
      <thead><tr><th className="ov-rowlabel" scope="col"><span className="visually-hidden">{uiText("Row")}</span></th>
        {table.columns.map((c, j) => { const sorted = sort?.column === j ? (sort.descending ? 'descending' : 'ascending') : undefined;
          return <th key={j} scope="col" aria-sort={sorted} className={c.numeric ? 'num' : ''}>
            {onSort ? <button className="ov-col" title={uiText("Sort by {0}", c.name)} onClick={() => onSort(j)}><span className="ov-col-name">{c.name}</span>{sorted && <span aria-hidden="true">{sorted === 'ascending' ? '↑' : '↓'}</span>}</button> : <span className="ov-col-name">{c.name}</span>}
            {!plain && <span className="ov-col-meta">{c.type}{c.missing ? (" " + uiText("· {0} missing", c.missing)) : ''}</span>}
            {!plain && c.summary && <span className="ov-col-meta">{c.summary}</span>}
          </th>; })}</tr></thead>
      <tbody>{table.rowLabels.map((label, i) => <tr key={i}><th scope="row" className="ov-rowlabel">{label}</th>{table.columns.map((c, j) => <td key={j} className={c.numeric ? 'num' : ''}>{c.values[i]}</td>)}</tr>)}</tbody>
    </table></div>
    <Pager offset={table.offset} count={table.rowLabels.length} total={table.rows} noun={noun} onPage={onPage} step={objectViewLimits.rows} />
    {table.columnsTotal > table.columns.length && <p className="ov-small">{table.columnsTotal - table.columns.length} {uiText("more columns are not shown.")}</p>}
    {table.sortRefused && <p className="ov-small">{table.sortRefused}</p>}
  </section>;
}

function Values({ values, onPage }: { values: NonNullable<Described['values']>; onPage: (offset: number) => void }) {
  const named = values.items.some(item => item.name !== null);
  return <section className="ov-section">
    <h3>{uiText("Values")}</h3>
    <ol className={'ov-values' + (named ? ' named' : '')} start={values.offset + 1}>
      {values.items.map((item, i) => <li key={i}>{named && <span className="ov-value-name">{item.name ?? ''}</span>}<span className="ov-value-text">{item.value}</span></li>)}
    </ol>
    <Pager offset={values.offset} count={values.items.length} total={values.total} noun={uiText("values")} onPage={onPage} step={objectViewLimits.rows} />
  </section>;
}

function Parts({ children, onPart, onPage }: { children: NonNullable<Described['children']>; onPart: (index: number) => void; onPage?: (offset: number) => void }) {
  return <section className="ov-section">
    <ul className="ov-parts">{children.items.map(part => <li key={part.index}>
      <button className="ov-part" title={part.expression} onClick={() => onPart(part.index)}>
        <span className="ov-part-name">{part.name}</span><span className="ov-part-type">{part.type}{part.size ? ' · ' + part.size : ''}</span>
        <span className="ov-part-summary">{part.summary}</span><Icon name="chevron" size={12} stroke={2} />
      </button></li>)}</ul>
    <Pager offset={children.offset} count={children.items.length} total={children.total} noun={uiText("parts")} onPage={onPage} step={objectViewLimits.rows} />
  </section>;
}
