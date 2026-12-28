import { uiLocale, uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { statements, unfinished } from './statements.js';
import { cellRelations, type CellRelations, type LineageCell } from './lineage.js';
import { CellScriptFlow } from './ui-flow.js';
import { Icon } from './ui-icons.js';
import { PlaceChip, PlacePopover, usePlaces, whereOf, HostRecoveryBar } from './ui-servers.js';
import { firstNotebook, showNotebook, takeCell, takePlot, useAskedCell, useAskedPlot, useShownNotebook } from './ui-notebook-target.js';
import { PlotIssue, PlotSessions } from './ui-plot-install.js';
import { notebookName, NotebookPick } from './ui-notebook-pick.js';
import { scopedCells } from './session-scope.js';
import { CodeBox, type CodeBoxHandle } from './ui-code-box.js';
import { CodeWorkbenchModal, type CodeModalRequest } from './ui-code-modal.js';
import { call, refused, agentName, agentNames, clock, durationText, useShell, withShell, versionOf, type CodeSuggestionItem, type Completions, type KernelShell, type SessionScope, type UiClient, type UiSnapshot, type KernelOutputs } from './ui-base.js';
export { versionOf };

// The project's live R and Python sessions, which the person shares with their Agent. Cells
// read in the order they were run, each with who ran it and why, its code, what it printed,
// its plots and how it ended. Where a session started or ended the list says so, since values
// from before an end are gone. The person runs their own cells below, in the same sessions.
type Read = KernelOutputs['kernel.read'];
export type Cell = Read['cells'][number];
export type Session = Read['sessions'][number];
export type Checkpoint = NonNullable<Read['checkpoints']>[number];
// An output as the views read it: printed text, or a plot with its size.
type Output = { kind: Cell['outputs'][number]['kind']; text?: string; plot?: number; width?: number; height?: number; figure?: unknown; figureProblem?: string };
type Language = Cell['language'];
export const languages: Language[] = ['r', 'python'];
export const languageName: Record<Language, string> = { r: 'R', python: 'Python' };
// A Notebook view at least wideViewPx shows the sessions beside the cells; narrower than tightViewPx
// switches cells into a dedicated compact summary card that guides detailed reading/editing to a
// pop-out code workbench or maximized pane.
export const notebookViewLimits = { cells: 500, codeLines: 14, tightCodeLines: 5, outputLines: 12, railPlots: 12, cachedPlots: 64, wideViewPx: 840, tightViewPx: 400, helpCodeChars: 2400, helpOutputChars: 2000 };
const me = 'browser:local';
const failure = (error: unknown) => error instanceof Error ? error.message : uiText("The live session could not be reached.");
export const at = (iso: string) => clock(Date.parse(iso));

interface Author { name: string; conversationId?: string; title?: string }
export function useAuthors(snapshot: UiSnapshot) {
  return useMemo(() => {
    const byPrincipal = new Map<string, Author>();
    for (const c of snapshot.conversations ?? []) if (c.principal) byPrincipal.set(c.principal, { name: agentName(c.client), conversationId: c.conversationId, title: c.title ?? undefined });
    const names = agentNames(snapshot);
    return (by: string): Author => by === me ? { name: uiText("You") } : byPrincipal.get(by) ?? { name: names.get(by) ?? uiText("An Agent") };
  }, [snapshot.conversations, snapshot.agents]);
}

// Views of one page read the sessions together: a read already on its way is shared,
// and the latest resolved snapshot stays warm per client/project so newly mounted views
// render immediately without flashing a loading state while refreshing in the background.
const reading = new WeakMap<UiClient, Map<string, Promise<Read>>>();
const resolvedReads = new WeakMap<UiClient, Map<string, Read>>();
function cachedRead(client: UiClient, projectId: string): Read | null {
  return resolvedReads.get(client)?.get(projectId) ?? null;
}
function rememberRead(client: UiClient, projectId: string, value: Read) {
  let mine = resolvedReads.get(client);
  if (!mine) { mine = new Map<string, Read>(); resolvedReads.set(client, mine); }
  mine.delete(projectId);
  mine.set(projectId, value);
  while (mine.size > 8) mine.delete(mine.keys().next().value!);
}
function readSessions(client: UiClient, projectId: string) {
  const mine = reading.get(client) ?? new Map<string, Promise<Read>>();
  reading.set(client, mine);
  let pending = mine.get(projectId);
  if (!pending) {
    pending = call(client, 'kernel.read', { projectId, limit: notebookViewLimits.cells }).then(value => {
      rememberRead(client, projectId, value);
      return value;
    });
    mine.set(projectId, pending);
    const done = () => { if (mine.get(projectId) === pending) mine.delete(projectId); };
    pending.then(done, done);
  }
  return pending;
}
export function useKernel(client: UiClient, projectId: string, cursor: number) {
  const [read, setRead] = useState<Read | null>(() => cachedRead(client, projectId));
  const [state, setState] = useState({ off: false, problem: '' });
  const again = () => readSessions(client, projectId).then(value => { setRead(value); setState({ off: false, problem: '' }); },
    error => setState({ off: refused(error), problem: failure(error) }));
  useEffect(() => {
    const warm = cachedRead(client, projectId);
    setRead(current => warm ?? (current ? null : current));
    void again();
  }, [client, projectId, cursor]);
  return { read, ...state, again };
}

// Plots are read once each and kept for this page; the oldest leave first.
const plotCache = new Map<string, Promise<string>>();
const resolvedPlots = new Map<string, string>();
export function usePlot(client: UiClient, projectId: string, cellId: string, plot: number) {
  const key = projectId + ':' + cellId + ':' + plot;
  const [src, setSrc] = useState<string | null>(() => resolvedPlots.get(key) ?? null);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let live = true;
    const warm = resolvedPlots.get(key) ?? null;
    if (warm) { setSrc(warm); setProblem(''); return; }
    setSrc(null); setProblem('');
    let pending = plotCache.get(key);
    if (!pending) {
      pending = call(client, 'kernel.plot', { projectId, cellId, plot }).then(value => {
        const dataUrl = `data:${value.mediaType};base64,${value.data}`;
        resolvedPlots.delete(key);
        resolvedPlots.set(key, dataUrl);
        while (resolvedPlots.size > notebookViewLimits.cachedPlots) resolvedPlots.delete(resolvedPlots.keys().next().value!);
        return dataUrl;
      });
      plotCache.set(key, pending); pending.catch(() => plotCache.delete(key));
      while (plotCache.size > notebookViewLimits.cachedPlots) plotCache.delete(plotCache.keys().next().value!);
    }
    pending.then(value => { if (live) setSrc(value); }, error => { if (live) setProblem(failure(error)); });
    return () => { live = false; };
  }, [client, projectId, cellId, plot, key]);
  return { src, problem };
}

// A small read-only rendering of one retained output, independent of which
// plot is currently selected in a live session.
export function PlotPreview({ client, projectId, cellId, plot, label }: {
  client: UiClient; projectId: string; cellId: string; plot: number; label: string;
}) {
  const { src, problem } = usePlot(client, projectId, cellId, plot);
  if (problem) return <span role="status" data-rho-view-state="error">{uiText("This plot could not be read.")} {problem}</span>;
  return src ? <img src={src} alt={label}/> : <span className="nb-plot-wait" aria-label={uiText("Reading the plot")}/>;
}

// What a figure on this page needs from it: who ran what, and the page's event cursor.
const FigureFacts = createContext<{ who?: (by: string) => Author; cursor?: number }>({});
function WithFacts({ snapshot, children }: { snapshot: UiSnapshot; children: ReactNode }) {
  const who = useAuthors(snapshot), cursor = (snapshot.kernelCursor ?? snapshot.cursor);
  return <FigureFacts.Provider value={useMemo(() => ({ who, cursor }), [who, cursor])}>{children}</FigureFacts.Provider>;
}
// A plot an extension described is drawn by the page's figure, with the picture standing in until
// then; one it could not describe says why under its picture.
function useFigure(client: UiClient, projectId: string, cell: Cell, output: Output, label: string, picture: ReactNode, fit = false) {
  const { figure } = useShell(), facts = useContext(FigureFacts);
  if (!output.figure || !figure) return null;
  return figure({ client, projectId, cellId: cell.cellId, plot: output.plot!, width: output.width || 1008, height: output.height || 720, label, name: uiText("{0} cell {1}, plot {2}", languageName[cell.language], cell.number, output.plot), fit, cursor: facts.cursor, fallback: picture,
    author: facts.who && (by => ({ name: facts.who!(by).name, mine: by === me })) });
}
function Plot({ client, projectId, cell, output, label }: { client: UiClient; projectId: string; cell: Cell; output: Output; label: string }) {
  const { src, problem } = usePlot(client, projectId, cell.cellId, output.plot!);
  // Plots are drawn at twice the size they are shown at, for sharp lines on dense screens.
  const width = Math.round((output.width || 1008) / 2), height = Math.round((output.height || 720) / 2);
  const picture = <figure className="nb-plot" style={{ maxWidth: width }}>{src ? <img src={src} width={width} height={height} alt={label} /> : <div className="nb-plot-wait" style={{ aspectRatio: `${width} / ${height}` }} aria-label={uiText("Reading the plot")} />}</figure>;
  const described = useFigure(client, projectId, cell, output, label, picture);
  if (problem) return <p className="nb-note">{uiText("This plot could not be read.")} {problem}</p>;
  return <>{described ?? picture}{output.figureProblem && <PlotIssue client={client} projectId={projectId} cell={cell} problem={output.figureProblem} />}</>;
}

function PlotLink({ client, projectId, cell, output, number, onPlot }: { client: UiClient; projectId: string; cell: Cell; output: Output; number: number; onPlot: (cellId: string, plot: number) => void }) {
  const { src, problem } = usePlot(client, projectId, cell.cellId, output.plot!);
  const label = uiText("Plot {0} drawn by {1}", number, cell.purpose ?? uiText("this cell"));
  return <><button type="button" className="nb-plot-link" title={uiText("Show it in Plots") + (output.figure ? uiText(", where its marks can be selected") : '')} onClick={() => onPlot(cell.cellId, output.plot!)}>
    {problem ? <span className="nb-plot-wait gone">{uiText("Not readable")}</span> : src ? <img src={src} alt={label} /> : <span className="nb-plot-wait" aria-label={uiText("Reading the plot")} />}
    <span><Icon name="chart" size={12} />{uiText("Plot")} {number}</span>
  </button>{output.figureProblem && <PlotIssue client={client} projectId={projectId} cell={cell} problem={output.figureProblem} />}</>;
}

// onPress: in normal/wide panes, clicking code edits in place; in tight panes (< 400px), code
// shows a crisp compact preview card whose click opens the spacious Large Code Workbench modal.
// For 1-line untitled cells in wide panes, metadata & actions sit inline beside the code so a
// simple command never wastes an entire empty header row.
export function Code({
  code, language, cellNumber, tight = false, editable = false, sending = false,
  headerLead, statusSlot, inlineMeta = false,
  onPress, onExpand, onEdit, onRerun,
}: {
  code: string;
  language: Language;
  cellNumber?: number;
  tight?: boolean;
  editable?: boolean;
  sending?: boolean;
  headerLead?: ReactNode;
  statusSlot?: ReactNode;
  inlineMeta?: boolean;
  onPress?: (at: { x: number; y: number }) => void;
  onExpand?: () => void;
  onEdit?: () => void;
  onRerun?: () => void;
}) {
  const lines = code.replace(/\n+$/, '').split('\n');
  const [whole, setWhole] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const previewCap = tight ? notebookViewLimits.tightCodeLines : notebookViewLimits.codeLines;
  const long = lines.length > previewCap + (tight ? 1 : 2);
  const shownLines = long && !whole ? lines.slice(0, previewCap) : lines;
  const shown = shownLines.join('\n');
  const ref = useRef<HTMLElement>(null), { highlight } = useShell();
  const copyCode = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(code).then(() => {
        setCopied(true);
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 1400);
      }, () => {});
    }
  };

  const oneLineInline = inlineMeta && !tight && !headerLead && lines.length === 1;
  const showGutter = !tight && !wrap && shownLines.length > 1;
  const interactive = (tight && !!onExpand) || (!tight && !!onPress);
  const lineCountLabel = lines.length === 1 ? uiText("1 line") : uiText("{0} lines", lines.length);

  useEffect(() => {
    let live = true;
    if (ref.current) ref.current.textContent = shown;
    highlight?.(shown, language).then(fragment => { if (live && fragment && ref.current) ref.current.replaceChildren(fragment); }, () => {});
    return () => { live = false; };
  }, [shown, language, highlight, oneLineInline]);

  const actionButtons = (
    <div className="nb-code-bar-actions">
      <button type="button" className={'nb-code-icon-btn' + (copied ? ' copied' : '')} aria-label={copied ? uiText("Copied") : uiText("Copy code")} title={copied ? uiText("Copied") : uiText("Copy code")} onClick={copyCode}>
        <Icon name={copied ? 'check' : 'copy'} size={13} />
      </button>
      {!tight && !oneLineInline && (
        <button type="button" className={'nb-code-icon-btn' + (wrap ? ' active' : '')} aria-pressed={wrap} aria-label={uiText("Wrap lines")} title={uiText("Toggle word wrap")} onClick={() => setWrap(v => !v)}>
          <Icon name="wrap" size={13} />
        </button>
      )}
      {onExpand && (
        <button type="button" className="nb-code-icon-btn" aria-label={editable ? uiText("Open in large editor") : uiText("Inspect in large window")} title={uiText("Open in large code window")} onClick={onExpand}>
          <Icon name="expand" size={13} />
        </button>
      )}
      {!tight && editable && onEdit && (
        <button type="button" className="nb-code-icon-btn" aria-label={uiText("Edit")} title={uiText("Edit its code here")} onClick={onEdit}>
          <Icon name="pencil" size={13} />
        </button>
      )}
      {editable && onRerun && (
        <button type="button" className="nb-code-icon-btn run" aria-label={uiText("Run again")} title={uiText("Run again, here")} disabled={sending} onClick={onRerun}>
          <Icon name="run" size={13} />
        </button>
      )}
    </div>
  );

  if (oneLineInline) {
    return <div className="nb-code nb-code-card one-line">
      <div className="nb-code-inline-row">
        <div
          className={'nb-code-body' + (interactive ? ' interactive' : '')}
          onClick={interactive ? (event => {
            if (window.getSelection()?.isCollapsed === false) return;
            onPress?.({ x: event.clientX, y: event.clientY });
          }) : undefined}
        >
          {cellNumber !== undefined && <span className="nb-code-num" aria-hidden="true">#{cellNumber}</span>}
          <pre className={interactive ? 'editable' : undefined}><code ref={ref}>{shown}</code></pre>
        </div>
        <div className="nb-code-inline-trail">
          {statusSlot && <div className="nb-bar-status">{statusSlot}</div>}
          {actionButtons}
        </div>
      </div>
    </div>;
  }

  return <div className={'nb-code nb-code-card' + (tight ? ' tight' : '') + (wrap && !tight ? ' wrap' : '') + (long && !whole ? ' clipped' : '')}>
    <div className="nb-code-bar">
      <div className="nb-code-bar-meta">
        {cellNumber !== undefined && <span className="nb-code-num" aria-hidden="true">#{cellNumber}</span>}
        <span className={'nb-code-lang ' + language}>{languageName[language]}</span>
        {headerLead}
        <span className="nb-code-lines">{lineCountLabel}</span>
        {!tight && statusSlot && <div className="nb-bar-status">{statusSlot}</div>}
      </div>
      {actionButtons}
    </div>
    <div
      className={'nb-code-body' + (interactive ? ' interactive' : '') + (tight && !whole ? ' faded' : '')}
      title={tight && onExpand ? uiText("Open in large code window") : undefined}
      onClick={interactive ? (event => {
        if (window.getSelection()?.isCollapsed === false) return;
        if (tight && onExpand) onExpand();
        else onPress?.({ x: event.clientX, y: event.clientY });
      }) : undefined}
    >
      {showGutter && (
        <div className="nb-code-gutter" aria-hidden="true">
          {shownLines.map((_, idx) => <span key={idx}>{idx + 1}</span>)}
        </div>
      )}
      <pre className={interactive ? 'editable' : undefined}><code ref={ref}>{shown}</code></pre>
    </div>
    {(long || (tight && onExpand)) && (
      <div className="nb-code-foot">
        {long ? (
          <button type="button" className="text-button nb-more" onClick={() => setWhole(!whole)}>
            {whole ? uiText("Collapse") : uiText("Show all {0} lines", lines.length)}
          </button>
        ) : <span className="nb-code-foot-spacer" />}
        {tight && onExpand && (
          <button type="button" className="nb-code-expand-pill" onClick={onExpand}>
            <Icon name="expand" size={11.5} stroke={2} />
            <span>{editable ? uiText("Open in large editor") : uiText("Inspect in large window")}</span>
          </button>
        )}
      </div>
    )}
  </div>;
}

// Long printed output shows its first lines; the rest is a click away. Errors show whole.
function Printed({ output }: { output: Output }) {
  const lines = (output.text ?? '').replace(/\n$/, '').split('\n');
  const [whole, setWhole] = useState(false);
  const long = output.kind !== 'error' && lines.length > notebookViewLimits.outputLines + 4;
  return <>
    <pre className={'nb-out ' + output.kind}>{long && !whole ? lines.slice(0, notebookViewLimits.outputLines).join('\n') : lines.join('\n')}</pre>
    {long && <button className="text-button nb-more nb-out-more" onClick={() => setWhole(!whole)}>{whole ? uiText("Show less") : uiText("Show all {0} lines", lines.length)}</button>}
  </>;
}

// A plot the cell saved to a project file (ggsave): the file is named, and its figure is drawn from
// the record kept for the bytes the cell saved, though the file may have been written again since.
type SavedFigure = NonNullable<Cell['saved']>[number];
// The file's picture stands in while its figure is read, and stays when the figure cannot be drawn.
function SavedPicture({ path, label }: { path: string; label: string }) {
  const { imageUrl } = useShell();
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true; setSrc(undefined);
    if (!imageUrl) { setSrc(null); return; }
    imageUrl(path).then(url => { if (live) setSrc(url); }, () => { if (live) setSrc(null); });
    return () => { live = false; };
  }, [imageUrl, path]);
  if (src === null) return null;
  return <figure className="nb-plot" style={{ maxWidth: 504 }}>{src ? <img src={src} alt={label} /> : <div className="nb-plot-wait" style={{ aspectRatio: '7 / 5' }} aria-label={uiText("Reading the figure")} />}</figure>;
}
function Saved({ client, projectId, cell, saved, named = false }: { client: UiClient; projectId: string; cell: Cell; saved: SavedFigure; named?: boolean }) {
  const { figure, openPath } = useShell(), facts = useContext(FigureFacts);
  const name = saved.path.split('/').at(-1)!;
  const head = <p className="nb-saved"><span>{uiText("Saved")}</span>{openPath ? <button className="text-button" title={(uiText("Show") + " ") + saved.path} onClick={() => openPath(saved.path)}>{saved.path}</button> : <code>{saved.path}</code>}
    {saved.figure ? <span className="nb-saved-what">{saved.figure.bound.toLocaleString()} {saved.figure.bound === 1 ? uiText("mark") : uiText("marks")} {uiText("bound to their rows")}</span>
      : saved.figureProblem ? <span className="nb-saved-what">{uiText("kept as a picture:")} {saved.figureProblem}</span> : null}</p>;
  if (named || !saved.figure || !figure) return head;
  const label = uiText("{0}, saved by {1}", name, cell.purpose ?? uiText("this cell"));
  return <>{head}{figure({ client, projectId, cellId: cell.cellId, file: { path: saved.path, sha256: saved.sha256, ...(saved.page ? { page: saved.page } : {}) }, width: 1008, label, name: uiText("{0} ({1} cell {2})", name, languageName[cell.language], cell.number),
    cursor: facts.cursor, fallback: <SavedPicture path={saved.path} label={label} />,
    author: facts.who && (by => ({ name: facts.who!(by).name, mine: by === me })) })}</>;
}

// On a page that shows plots in a view of their own, a cell's plot is a small picture that brings
// it forward there, and a figure it saved is named with the file it went to: the Plots view and the
// file's own view are where each is looked at, its marks selected and asked about.
function Outputs({ cell, client, projectId, onPlot, plotNumber }: { cell: Cell; client: UiClient; projectId: string; onPlot?: (cellId: string, plot: number) => void; plotNumber?: (cellId: string, plot: number) => number | undefined }) {
  let plots = 0;
  const purpose = cell.purpose ?? uiText("this cell");
  return <>
    {cell.outputs.map((output, i) => output.kind === 'plot'
      ? onPlot ? <PlotLink key={i} client={client} projectId={projectId} cell={cell} output={output} number={plotNumber?.(cell.cellId, output.plot!) ?? ++plots} onPlot={onPlot} />
        : <Plot key={i} client={client} projectId={projectId} cell={cell} output={output} label={uiText("Plot {0} drawn by {1}", ++plots, purpose)} />
      : <Printed key={i} output={output} />)}
    {(cell.saved ?? []).map(saved => <Saved key={saved.number} client={client} projectId={projectId} cell={cell} saved={saved} named={!!onPlot} />)}
    {cell.cut && <p className="nb-note">{uiText("Only the first")} {sizeText(cell.kept)} {uiText("of the")} {sizeText(cell.bytes)} {uiText("it printed were kept.")}</p>}
  </>;
}
const sizeText = (bytes: number) => bytes < 1024 ? bytes + ' bytes' : bytes < 1024 * 1024 ? Math.round(bytes / 1024) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';

function Ending({ cell, now }: { cell: Cell; now: number }) {
  const took = cell.startedAt && cell.endedAt ? durationText(Date.parse(cell.endedAt) - Date.parse(cell.startedAt)) : '';
  if (cell.state === 'queued') return <span className="nb-ending waiting">{uiText("Waiting")}</span>;
  if (cell.state === 'running') return <span className="nb-ending running"><span className="pulse-dot" aria-hidden="true" />{uiText("Running")} {durationText(now - Date.parse(cell.startedAt ?? cell.queuedAt))}</span>;
  if (cell.state === 'done') return <span className="nb-ending">{took}</span>;
  if (cell.state === 'error') return <span className="nb-ending failed">{uiText("Error")}{took ? ' · ' + took : ''}</span>;
  if (cell.state === 'interrupted') return <span className="nb-ending failed">{uiText("Interrupted")}{took ? ' · ' + took : ''}</span>;
  if (cell.state === 'not-run') return <span className="nb-ending">{uiText("Not run")}</span>;
  return <span className="nb-ending failed">{uiText("Outcome unknown")}</span>;
}

// A cell named where another reads from it or is read by it; it goes to that cell where the page
// shows it. A cell lists at most `cells` of the later cells that read a value; the rest are counted.
export const relationLimits = { cells: 3 };
function CellLink({ cell, language, onCell, what }: { cell: LineageCell; language: Language; onCell?: (cellId: string) => void; what: string }) {
  const name = `${languageName[language]} ${cell.number}`;
  return onCell ? <button className="nb-cell-link" title={uiText("Go to {0}, which {1}", name, what)} onClick={() => onCell(cell.cellId)}>{name}</button> : <span className="nb-cell-link">{name}</span>;
}
// The later cells that read a value, at most `cells` of them; the rest are counted.
function CellLinks({ cells, language, onCell }: { cells: LineageCell[]; language: Language; onCell?: (cellId: string) => void }) {
  const shown = cells.slice(0, relationLimits.cells);
  return <>{shown.map((c, i) => <span key={c.cellId} className="nb-cell-links"><CellLink cell={c} language={language} onCell={onCell} what={uiText("read it")} />{i < shown.length - 1 && ','}</span>)}{cells.length > shown.length && <span>{uiText("and")} {cells.length - shown.length} {uiText("more")}</span>}</>;
}
// The cells that produced a session's current values, following any checkpoint chain it restored.
export function sessionChainCells(cells: readonly Cell[], sessions: readonly Session[] | undefined, sessionId: string | undefined): Cell[] {
  if (!sessionId) return [];
  const byId = new Map((sessions ?? []).map(s => [s.sessionId, s]));
  const chain: Array<{ sessionId: string; untilCellId: string | null }> = [{ sessionId, untilCellId: null }];
  const seen = new Set<string>([sessionId]);
  let cur = byId.get(sessionId);
  while (cur?.restoredFrom?.sessionId && !seen.has(cur.restoredFrom.sessionId)) {
    seen.add(cur.restoredFrom.sessionId);
    chain.unshift({ sessionId: cur.restoredFrom.sessionId, untilCellId: cur.restoredFrom.afterCellId ?? null });
    cur = byId.get(cur.restoredFrom.sessionId);
  }
  const out: Cell[] = [];
  for (const step of chain) {
    const own = cells.filter(c => c.sessionId === step.sessionId);
    const cut = step.untilCellId ? own.findIndex(c => c.cellId === step.untilCellId) : -1;
    out.push(...(cut >= 0 ? own.slice(0, cut + 1) : own));
  }
  return out;
}

// What each session's cells read from each other, by session (including values restored from an earlier session's checkpoint).
export function useRelations(cells: Cell[], sessions?: readonly Session[]) {
  return useMemo(() => {
    const sessionIds = new Set<string>([...cells.map(c => c.sessionId), ...(sessions ?? []).map(s => s.sessionId)]);
    const out = new Map<string, CellRelations>(), all: CellRelations = { reads: new Map(), readers: new Map(), maker: new Map() };
    for (const id of sessionIds) {
      const list = sessionChainCells(cells, sessions, id);
      if (!list.length) continue;
      const r = cellRelations(list.map(c => ({ ...c, plots: 0 })));
      out.set(id, r);
      for (const [k, v] of r.reads) if (cells.some(c => c.cellId === k && c.sessionId === id)) all.reads.set(k, v);
      for (const [k, v] of r.readers) all.readers.set(k, v);
    }
    return { bySession: out, all };
  }, [cells, sessions]);
}

// One cell, as a notebook draws it: its place in the order run in the gutter, the code, how it ended
// under the code, then what it printed. A cell an Agent ran, or one run for a stated purpose, says
// who and why above its code; the person's own cells need no title. The language is written on a
// cell only where the notebook holds cells of both (`mixed`); else the notebook's bar says it once.
// Its code is written over where it stands: pressing the code, or Edit, makes it a box to type in,
// and running it there runs a new cell in this one's place. The runs it took the place of stay in
// the record and are listed under it (`earlier`).
function CellView({ cell, earlier = [], reveal, author, who, client, projectId, now, onRun, complete, onConversation, onObject, relations, onCell, elsewhere, onPlot, plotNumber, mixed, tight = false, onOpenModal }: {
  elsewhere?: string; onPlot?: (cellId: string, plot: number) => void; plotNumber?: (cellId: string, plot: number) => number | undefined; mixed?: boolean; earlier?: Cell[]; reveal?: { cellId: string };
  cell: Cell; author: Author; who: (by: string) => Author; client: UiClient; projectId: string; now: number;
  // Runs code in this cell's place and answers why it could not be sent, or nothing.
  onRun?: (cell: Cell, code: string) => Promise<string>; complete?: (cell: Cell) => (line: string) => Promise<Completions | null>;
  onConversation: (id: string) => void; onObject?: (language: Language, name: string) => void;
  relations?: CellRelations; onCell?: (cellId: string) => void;
  tight?: boolean; onOpenModal?: (cell: Cell, authorName: string, editable: boolean, initialDraft?: string) => void;
}) {
  const settled = !['queued', 'running'].includes(cell.state);
  const reads = relations?.reads.get(cell.cellId) ?? [], readers = relations?.readers.get(cell.cellId);
  const value = (name: string) => onObject
    ? <button className="nb-value" title={(uiText("Look at") + " ") + name} onClick={() => onObject(cell.language, name)}>{name}</button>
    : <code className="nb-value">{name}</code>;
  const interrupted = cell.interrupt ? uiText("Interrupted by {0} at {1}.", who(cell.interrupt.by).name === 'You' ? 'you' : who(cell.interrupt.by).name, at(cell.interrupt.at)) : null;
  const name = uiText("{0} cell {1}", languageName[cell.language], cell.number), titled = !!cell.purpose || cell.by !== me;
  // The code being written over this cell: where the keyboard goes once the box is there (the
  // point pressed, or its end), and whether the box has taken the code's place yet.
  const [edit, setEdit] = useState<{ draft: string; at: { x: number; y: number } | true; ready: boolean } | null>(null);
  const [editWrap, setEditWrap] = useState(false);
  const [sending, setSending] = useState(false), [refusal, setRefusal] = useState(''), [history, setHistory] = useState(false);
  useLayoutEffect(() => {
    if (reveal && earlier.some(run => run.cellId === reveal.cellId)) setHistory(true);
  }, [reveal]);
  const editable = !!onRun && settled;
  const openModal = (initialDraft?: string) => onOpenModal?.(cell, author.name, editable, initialDraft);
  const begin = (at: { x: number; y: number } | true) => {
    if (!editable || edit) return;
    if (tight && onOpenModal) { openModal(); return; }
    setRefusal('');
    setEdit({ draft: cell.code, at, ready: false });
  };
  const leave = () => { setEdit(null); setRefusal(''); };
  const send = async (code: string) => {
    if (!onRun || sending || !code.trim()) return;
    setSending(true); setRefusal('');
    const why = await onRun(cell, code);
    setSending(false);
    if (why) setRefusal(why); else setEdit(null);
  };
  const statusContent = <>
    <span className="visually-hidden">{name}{titled ? '' : uiText(", run by you")}.</span>
    <Ending cell={cell} now={now} />
    <time dateTime={cell.queuedAt}>{at(cell.queuedAt)}</time>
    {elsewhere && <span className="nb-elsewhere" title={(uiText("Run in") + " ") + elsewhere + uiText(", in the same session")}>{elsewhere}</span>}
    {earlier.length > 0 && <button type="button" className="text-button nb-earlier-toggle" aria-expanded={history} onClick={() => setHistory(!history)}>{earlier.length} {uiText("earlier")} {earlier.length === 1 ? uiText("run") : uiText("runs")}</button>}
    {mixed && <span className="nb-cell-lang" aria-hidden="true">{languageName[cell.language]}</span>}
  </>;
  const headerLead = titled ? <>
    <span className="nb-who">{author.conversationId
      ? <button className="text-button" title={author.title ? (uiText("Open") + " ") + author.title : undefined} onClick={() => onConversation(author.conversationId!)}>{author.name}</button>
      : author.name}</span>
    {cell.purpose && <span className="nb-purpose" title={cell.purpose}>{cell.purpose}</span>}
  </> : undefined;
  const hasValues = settled && (reads.length > 0 || (cell.defined?.length ?? 0) > 0 || (cell.removed?.length ?? 0) > 0);
  const hasProblem = !!(interrupted || (cell.problem && cell.state !== 'interrupted'));
  const hasOutputs = cell.outputs.length > 0 || (cell.saved?.length ?? 0) > 0 || !!cell.cut;
  const hasHelp = ['error', 'unknown', 'not-run'].includes(cell.state);
  const hasResult = hasOutputs || hasValues || hasProblem || hasHelp;

  return <li className={'nb-cell ' + cell.state + ' ' + cell.language + (cell.by === me ? ' mine' : '') + (edit ? ' editing' : '') + (tight ? ' tight' : '')} id={'cell-' + cell.cellId}>
    <div className="nb-body">
      {tight && titled && <header className="nb-head">
        {headerLead}
      </header>}
      {/* Unified framed cell card: code + docked outputs share one crisp surface without empty bands. */}
      <div className={'nb-cell-frame' + (edit ? ' editing' : '') + (hasResult ? ' has-result' : '')}>
        <div className="nb-input" onBlur={event => { if (edit && !sending && edit.draft === cell.code && !event.currentTarget.contains(event.relatedTarget as Node | null)) leave(); }}>
          <div className="nb-gutter" aria-hidden="true"><span className="nb-number" title={name}>{cell.state === 'running' ? '*' : cell.state === 'queued' ? ' ' : cell.number}</span></div>
          {!edit?.ready && (
            <Code
              code={cell.code}
              language={cell.language}
              cellNumber={cell.number}
              tight={tight}
              editable={editable}
              sending={sending}
              headerLead={!tight ? headerLead : undefined}
              statusSlot={!tight ? statusContent : undefined}
              inlineMeta={!tight}
              onPress={editable ? begin : undefined}
              onExpand={onOpenModal ? () => openModal() : undefined}
              onEdit={editable ? () => begin(true) : undefined}
              onRerun={editable ? () => void send(cell.code) : undefined}
            />
          )}
          {edit && <div className={'nb-edit' + (edit.ready ? '' : ' waiting')}>
            <div className="nb-edit-head">
              <span className={'nb-code-lang ' + cell.language}>{languageName[cell.language]}</span>
              {headerLead ?? <span className="nb-code-lines">{name}</span>}
              <div className="nb-code-bar-actions">
                <button type="button" className={'nb-code-icon-btn' + (editWrap ? ' active' : '')} aria-pressed={editWrap} aria-label={uiText("Wrap lines")} title={uiText("Toggle word wrap")} onClick={() => setEditWrap(v => !v)}>
                  <Icon name="wrap" size={13} />
                </button>
                {onOpenModal && (
                  <button type="button" className="nb-code-icon-btn" aria-label={uiText("Open in large editor")} title={uiText("Open in large code window")} onClick={() => { const draftNow = edit.draft; setEdit(null); openModal(draftNow); }}>
                    <Icon name="expand" size={13} />
                  </button>
                )}
              </div>
            </div>
            <CodeBox value={edit.draft} onChange={draft => setEdit(was => was && { ...was, draft })} language={cell.language} label={name + uiText(", edited where it stands")} wrap={editWrap} lineNumbers highlightActiveLine focusAt={edit.at}
              onRun={() => void send(edit.draft)} onCancel={() => leave()} complete={complete?.(cell)} onReady={() => setEdit(was => was && { ...was, ready: true })} />
            <div className="nb-edit-foot">
              <small>{uiText("Shift+Enter runs it here · Esc leaves it as it was")}</small>
              <button type="button" className="secondary" disabled={sending} onClick={() => leave()}>{uiText("Cancel")}</button>
              <button type="button" className="primary" disabled={sending || !edit.draft.trim()} onClick={() => void send(edit.draft)}><Icon name="run" size={12} stroke={2} />{sending ? uiText("Sending…") : uiText("Run")}</button>
            </div>
          </div>}
        </div>
        {refusal && <p className="inline-error nb-cell-refusal" role="alert">{refusal}</p>}
        {hasResult && <div className="nb-cell-result">
          <Outputs cell={cell} client={client} projectId={projectId} onPlot={onPlot} plotNumber={plotNumber} />
          {hasValues && <p className="nb-values">
            {reads.length > 0 && <><span>{uiText("Read")}</span>{reads.map(({ name, from }) => <span key={name} className="nb-rel">{value(name)}{from && <>{uiText("from")} <CellLink cell={from} language={cell.language} onCell={onCell} what={uiText("made it")} /></>}</span>)}</>}
            {(cell.defined?.length ?? 0) > 0 && <><span>{uiText("Made or changed")}</span>{cell.defined!.map(name => {
              const by = readers?.get(name) ?? [];
              return <span key={name} className="nb-rel">{value(name)}{by.length > 0 && <>{uiText("read in")} <CellLinks cells={by} language={cell.language} onCell={onCell} /></>}</span>;
            })}</>}
            {(cell.removed?.length ?? 0) > 0 && <><span>{uiText("Removed")}</span>{cell.removed!.map(name => <code key={name} className="nb-value gone">{name}</code>)}</>}
          </p>}
          {hasProblem && <p className="nb-problem">{interrupted ?? cell.problem}</p>}
          <CellHelp cell={cell} projectId={projectId} />
        </div>}
      </div>
      {tight && <p className="nb-status">{statusContent}</p>}
      {settled && <CellScriptFlow code={cell.code} language={cell.language} />}
      {history && earlier.length > 0 && <ol className="nb-earlier" aria-label={(uiText("Earlier runs in the place of") + " ") + name}>{earlier.map(run => <CellView key={run.cellId} cell={run} author={who(run.by)} who={who} client={client} projectId={projectId} now={now}
        onConversation={onConversation} relations={relations} onCell={onCell} mixed={mixed} tight={tight} onOpenModal={onOpenModal} />)}</ol>}
    </div>
  </li>;
}

// Where a session started and where it ended, among the cells.
function Mark({ session, edge, who, checkpoint }: { session: Session; edge: 'start' | 'end'; who: (by: string) => Author; checkpoint?: Checkpoint }) {
  const name = languageName[session.language];
  if (edge === 'start') {
    const by = who(session.startedBy).name;
    const restored = session.restoredFrom ? (" " + uiText("· restored {0} {1}{2}", session.restoredFrom.count, session.restoredFrom.count === 1 ? uiText("value") : uiText("values"), session.restoredFrom.skippedCount ? (" " + uiText("({0} skipped)", session.restoredFrom.skippedCount)) : '')) : '';
    return <li className="nb-mark"><span>{session.version ? versionOf(session) : name + (" " + uiText("session"))} {uiText("started")}{session.place ? ' ' + whereOf(session) : ''}{restored} {uiText("· by")} {by === 'You' ? uiText("you") : by} {uiText("at")} {at(session.startedAt)}</span></li>;
  }
  return <li className={'nb-mark ended' + (session.ending === 'stopped' ? '' : ' problem')}>
    <span>{name} {uiText("session ended at")} {at(session.endedAt!)} · {endedHow(session, who, checkpoint)}.</span>
    {session.problem && session.ending !== 'stopped' && session.ending !== 'rho-closed' &&
      !(checkpoint?.sessionId === session.sessionId && checkpoint.autoRestore && session.problem.includes('its variables are gone')) && <small role={session.ending === 'not-started' ? 'alert' : undefined}>{session.ending === 'disconnected' ? uiText("Its process there{0} was not seen to end.", session.pid ? ` (${session.pid})` : '') : session.problem}</small>}
  </li>;
}

// How a session ended, as its marks say it.
export function endedHow(session: Session, who: (by: string) => Author, checkpoint?: Checkpoint) {
  if (session.ending === 'not-started') return uiText("it did not start");
  if (session.ending === 'disconnected') return uiText("the connection to {0} was lost. Its values are out of reach", session.place?.label ?? uiText("its server"));
  const how = session.ending === 'stopped' ? uiText("stopped by {0}", session.stop ? (who(session.stop.by).name === 'You' ? uiText("you") : who(session.stop.by).name) : uiText("request"))
    : session.ending === 'rho-closed' ? uiText("Rho closed") : uiText("its process ended");
  if (checkpoint && checkpoint.sessionId === session.sessionId && checkpoint.autoRestore && (checkpoint.variables.length + checkpoint.variablesOmitted) > 0) {
    const total = checkpoint.variables.length + checkpoint.variablesOmitted;
    return uiText("{0}. {1} {2} saved in checkpoint at {3}{4}", how, total, total === 1 ? uiText("value") : uiText("values"), at(checkpoint.createdAt), checkpoint.skipped.length ? uiText(", {0} skipped", checkpoint.skipped.length) : '');
  }
  return how + uiText(". Values defined before this are gone");
}

function SessionRow({ language, session, onInterrupt, onStop, asking }: { language: Language; session: Session | undefined; onInterrupt: () => void; onStop: (session: Session) => void; asking: string }) {
  const name = languageName[language];
  if (!session || session.state === 'ended') return <div className="nb-session off">
    <span className="nb-dot" aria-hidden="true" />
    <div><strong>{name}</strong><small>{session ? (uiText("Ended. The next") + " ") + name + (" " + uiText("cell starts a new session.")) : (uiText("Starts with the first") + " ") + name + (" " + uiText("cell."))}</small></div>
  </div>;
  const busy = session.state === 'busy';
  return <div className={'nb-session ' + session.state}>
    <span className="nb-dot" aria-hidden="true" />
    <div><strong>{session.version ? versionOf(session) : name}</strong><small>{[whereOf(session), session.state === 'starting' ? (session.place ? uiText("Connecting…") : uiText("Starting…")) : busy ? uiText("Running a cell") : uiText("Idle"), `${session.cells} ${session.cells === 1 ? uiText("cell") : uiText("cells")}`].filter(Boolean).join(' · ')}</small></div>
    <div className="nb-session-actions">
      {busy && <button className="secondary" disabled={asking.startsWith('interrupt:')} onClick={onInterrupt}>{uiText("Interrupt")}</button>}
      <button className="text-button" disabled={asking === 'stop:' + session.sessionId} title={uiText("End the {0} session; its values are gone", name)} onClick={() => onStop(session)}>{uiText("Stop")}</button>
    </div>
  </div>;
}

// The session shown is the person's choice, else the one the newest cell ran in.
function Variables({ sessions, onObject, pane = false, recent, relations, onCell }: { sessions: Partial<Record<Language, Session>>; onObject?: (language: Language, name: string) => void; pane?: boolean; recent?: Language; relations?: Map<string, CellRelations>; onCell?: (cellId: string) => void }) {
  const live = languages.filter(l => sessions[l] && sessions[l]!.state !== 'ended');
  const [chosen, setChosen] = useState<Language | null>(null);
  useEffect(() => setChosen(null), [recent]);
  const shown = chosen && live.includes(chosen) ? chosen : recent && live.includes(recent) ? recent : live[live.length - 1] ?? null;
  const session = shown ? sessions[shown] : undefined;
  const id = useId();
  return <section className={'nb-rail-section' + (pane ? ' nb-pane-section' : '')} aria-labelledby={id}>
    <header>{pane
      ? <h2 id={id} className="nb-pane-state">{session ? <><span className={'nb-dot ' + session.state} aria-hidden="true" />{[versionOf(session), whereOf(session), session.state === 'busy' ? uiText("running a cell") : session.state === 'starting' ? uiText("starting") : uiText("idle"), `${session.variables.length + session.variablesOmitted} ${session.variables.length + session.variablesOmitted === 1 ? uiText("value") : uiText("values")}`].filter(Boolean).join(' · ')}</> : uiText("Variables")}</h2>
      : <h2 id={id}>{uiText("Variables")}</h2>}
      {live.length > 1 && <div className="nb-tabs" role="group" aria-label={uiText("Session")}>{live.map(l => <button key={l} aria-pressed={l === shown} onClick={() => setChosen(l)}>{languageName[l]}</button>)}</div>}
    </header>
    {!session ? <p className="nb-empty-line">{pane ? uiText("No live session. Values show here once a cell runs in R or Python, from the Notebook or a script's line.") : uiText("No live session.")}</p>
      : !session.variables.length ? <p className="nb-empty-line">{uiText("Nothing defined in")} {languageName[session.language]} {uiText("yet.")}</p>
      : <ul className="nb-vars">{session.variables.map(v => <li key={v.name} title={v.summary}>
          {onObject ? <button className="nb-var-name" title={(uiText("Look at") + " ") + v.name} onClick={() => onObject(session.language, v.name)}>{v.name}</button> : <span className="nb-var-name">{v.name}</span>}<span className="nb-var-type">{v.type}{v.size ? ' · ' + v.size : ''}</span>
          {v.summary && <span className="nb-var-summary">{v.summary}</span>}
          <Made name={v.name} session={session} relations={relations?.get(session.sessionId)} onCell={onCell} />
        </li>)}</ul>}
    {session && session.variablesOmitted > 0 && <p className="nb-note">{session.variablesOmitted} {uiText("more not listed.")}</p>}
  </section>;
}

// Where a value came from and where it went: the cell that made it as it is now, and the later
// cells that read that version.
function Made({ name, session, relations, onCell }: { name: string; session: Session; relations?: CellRelations; onCell?: (cellId: string) => void }) {
  const maker = relations?.maker.get(name);
  if (!maker) return null;
  const by = relations!.readers.get(maker.cellId)?.get(name) ?? [];
  return <span className="nb-var-made">{uiText("Made in")} <CellLink cell={maker} language={session.language} onCell={onCell} what={uiText("made it")} />
    {by.length > 0 && <> {uiText("· read in")} <CellLinks cells={by} language={session.language} onCell={onCell} /></>}</span>;
}

function RailPlot({ client, projectId, cell, output, onShow }: { client: UiClient; projectId: string; cell: Cell; output: Output; onShow: () => void }) {
  const { src } = usePlot(client, projectId, cell.cellId, output.plot!);
  const label = (cell.purpose ?? uiText("{0} cell {1}", languageName[cell.language], cell.number));
  return <button className="nb-thumb" title={(uiText("Show") + " ") + label} onClick={onShow}>{src ? <img src={src} alt="" /> : <span className="nb-plot-wait" />}<span>{label}</span></button>;
}

// Natural-language placeholder for the Notebook composer: calm, clear, and never pretends
// to be pre-filled runnable code.
function composerPlaceholder(language: Language, canAi: boolean, tight: boolean) {
  const name = languageName[language];
  if (tight || !canAi) return uiText("Write {0} code…", name);
  return uiText("Write {0} code, or switch to AI to describe what you want…", name);
}

// Detects when a person typed natural-language intent directly into Code mode (outside strings
// and comments), so we can offer a 1-click "Generate with AI" shortcut without getting in the way.
function looksLikeNaturalLanguage(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  if (/^(?:\/ai\b|[?？]\s*\S)/i.test(text)) return true;
  // Strip quoted strings and `#` comments before inspecting bare text.
  const bare = text
    .replace(/#[^\n]*/g, '')
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
  if (/[\u4e00-\u9fff]/.test(bare)) return true;
  if (!/[=<>()\[\]{}$;]/.test(bare) && /^(?:plot|draw|show|check|filter|compute|calculate|summarize|summarise|compare|group|sort|merge|save|fix|make|create|find|list|count|run|fit|test)\s+\S+(?:\s+\S+){2,}/i.test(bare.trim())) {
    return true;
  }
  return false;
}

function stripAiPrefix(raw: string): string {
  return raw.trim().replace(/^(?:\/ai\s+|[?？]\s*)/i, '').trim();
}

interface QuickIntentChip {
  label: string;
  intent: string;
  code?: string;
  fromAi?: boolean;
}

// Zero-latency context-aware starter intents grounded in actual live session variables and recent
// errors. Clicking one asks the user's configured AI Agent to write tailored runnable code.
function buildQuickIntentChips(
  language: Language,
  session: Session | undefined,
  checkpoint: Checkpoint | undefined,
  latestCell: Cell | undefined,
): QuickIntentChip[] {
  const chips: QuickIntentChip[] = [];
  if (latestCell && ['error', 'unknown'].includes(latestCell.state)) {
    chips.push({
      label: uiText("Fix latest error"),
      intent: uiText("Fix latest error"),
    });
  }
  const vars = session && session.state !== 'ended' ? session.variables : checkpoint?.variables ?? [];
  const bySize = [...vars].sort((a, b) => b.bytes - a.bytes);
  const matrix = bySize.find(v => /^(matrix|array|ndarray)$/i.test(v.type));
  const table = bySize.find(v => /^(data\.frame|tbl_df|data\.table|DataFrame)$/i.test(v.type));
  const model = bySize.find(v => /^(lm|glm|htest|nls|aov|coxph|gam)$/i.test(v.type));

  if (matrix) {
    chips.push({
      label: uiText("Plot {0} heatmap", matrix.name),
      intent: `Plot a clean clustered heatmap of ${matrix.name} with readable labels.`,
    });
  }
  if (table) {
    chips.push({
      label: uiText("Check {0} summary & missing", table.name),
      intent: `Summarize key numeric columns and missing value counts in ${table.name}.`,
    });
    if (chips.length < 3) {
      chips.push({
        label: uiText("Visualize {0}", table.name),
        intent: `Create an informative publication-quality visualization for ${table.name} using its main columns.`,
      });
    }
  }
  if (model && chips.length < 3) {
    chips.push({
      label: uiText("Inspect model summary & diagnostics"),
      intent: `Extract a tidy coefficient summary table and diagnostic plot for ${model.name}.`,
    });
  }
  if (!chips.length) {
    chips.push({
      label: uiText("Preview project data"),
      intent: language === 'r'
        ? 'List data files in the current project folder and load a preview of the first table.'
        : 'List data files in the current project folder and load a preview of the first table with pandas.',
    });
  }
  return chips.slice(0, 3);
}

// The session a notebook's cell runs in: the project's, shared with the Agent, or a notebook's own.
const runsIn = (language: Language, own?: boolean) => own ? uiText("this notebook's own {0} session", languageName[language]) : uiText("the {0} session you share with the Agent", languageName[language]);
// Which session a cell goes to, as the chip each cell carries: pressing it switches to the other.
function LanguageChip({ language, onLanguage, own }: { language: Language; onLanguage: (language: Language) => void; own?: boolean }) {
  const other: Language = language === 'r' ? 'python' : 'r';
  return <button type="button" className={'nb-lang-switch ' + language} aria-label={uiText("{0}. Switch to {1}", languageName[language], languageName[other])}
    title={uiText("Runs in {0}. Switch to {1}", runsIn(language, own), languageName[other])} onClick={() => onLanguage(other)}>
    {languageName[language]}<Icon name="updown" size={10} stroke={2.2} /></button>;
}

// Switching sessions opens the notebook that owns the process. It never changes a
// server default, relabels another notebook's history or starts a new process.
function SessionChip({ language, session, checkpoint, sessions, names, linked, omitLanguage = false }: {
  language: Language; session: Session | undefined; checkpoint?: Checkpoint;
  sessions: Session[]; names?: NotebookNames; linked: Pick<Linked, 'openSession' | 'sessions'>;
  omitLanguage?: boolean;
}) {
  const Popover = useContext(PlacePopover);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus({ preventScroll: true });
  };
  const live = session && session.state !== 'ended' ? session : undefined;
  const savedCount = !live && checkpoint ? checkpoint.variables.length + checkpoint.variablesOmitted : 0;
  const available = sessions.filter(s => s.language === language);
  const state = live
    ? (live.state === 'busy' ? uiText("running") : live.state === 'starting' ? uiText("starting") : uiText("idle"))
    : savedCount ? uiText("{0} saved", savedCount)
    : session?.ending === 'not-started' ? uiText("failed to start") : sessions.length ? uiText("Choose session") : uiText("not started");
  const compactVer = live ? versionOf(live).replace(/^(?:R|Python)\b\s*/i, '') : '';
  const labelText = omitLanguage
    ? (compactVer ? `${compactVer} · ${state}` : state)
    : `${live?.version ? versionOf(live) : languageName[language]} · ${state}`;
  const picker = Popover && linked.openSession && (sessions.length > 0 || open);
  return <>
    <button ref={button} type="button" className={'nb-session-chip ' + (live?.state ?? (savedCount ? 'saved' : 'off'))}
      aria-haspopup={picker ? 'dialog' : undefined} aria-expanded={picker ? open : undefined}
      title={picker ? uiText("Choose a live session") : uiText("Show the sessions")}
      onClick={() => picker ? setOpen(!open) : linked.sessions()}>
      <span className="nb-dot" aria-hidden="true" /><span>{labelText}</span>
      {picker && <Icon name="updown" size={11} stroke={2.2} />}
    </button>
    {picker && <Popover open={open} anchor={button.current} label={uiText("Choose a live session")} className="sv-chip-menu nb-session-menu" autoFocusFirst onClose={close}>
      <p>{sessions.length ? uiText("Open a running session in its notebook") : uiText("No live sessions")}</p>
      {[...available, ...sessions.filter(s => s.language !== language)].map(s => {
        const selected = s.sessionId === live?.sessionId;
        const location = [s.place?.label ?? uiText("This machine"), s.place && s.host, s.jobId ? (uiText("Job") + " ") + s.jobId : s.pid ? 'PID ' + s.pid : null].filter(Boolean).join(' · ');
        const sState = s.state === 'busy' ? uiText("running") : s.state === 'starting' ? uiText("starting") : uiText("idle");
        return <button key={s.sessionId} type="button" aria-pressed={selected} onClick={() => {
          close(selected);
          linked.openSession?.(s.notebook ?? null, s.language);
        }}>
          <span className={'nb-dot ' + s.state} aria-hidden="true" />
          <span><strong>{languageName[s.language]}</strong> · {notebookName(s.notebook, names)}
            <small>{location} · {sState}</small></span>
          {selected && <Icon name="check" size={14} />}
        </button>;
      })}
      <button type="button" className="nb-manage" onClick={() => { close(false); linked.sessions(); }}>
        <Icon name="monitor" size={14} />{uiText("Manage sessions")}
      </button>
    </Popover>}
  </>;
}

// Dual-mode Notebook composer: write R/Python directly in Code mode, or switch to AI mode to
// describe your intent in natural language and have your configured Agent draft runnable code
// grounded in live session variables and recent cells. Generated code is always reviewable and
// editable before running.
function Composer({
  projectId, notebook, language, setLanguage, showLanguage = true, jobNotice, draft, setDraft,
  busy, problem, note, onRun, onInterrupt, running, input, placeholder, small, tight = false,
  kernel, own, complete, onExpand, quickChips,
}: {
  projectId: string; notebook?: string | null;
  jobNotice?: ReactNode; own?: boolean; language: Language; setLanguage: (l: Language) => void;
  showLanguage?: boolean; draft: string; setDraft: (t: string) => void; busy: boolean; problem: string;
  note?: string; placeholder: string; small?: boolean; tight?: boolean;
  onRun: () => void; onInterrupt: () => void; running: boolean; input: React.RefObject<CodeBoxHandle | null>;
  kernel?: ReactNode; complete?: (line: string) => Promise<Completions | null>; onExpand?: () => void;
  quickChips: QuickIntentChip[];
}) {
  const shell = useShell();
  const canAi = !!shell.codeAssist;
  const [mode, setMode] = useState<'code' | 'ai'>('code');
  const [aiIntent, setAiIntent] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [suggestBusy, setSuggestBusy] = useState(false);
  const [aiProblem, setAiProblem] = useState('');
  const [aiNote, setAiNote] = useState<{ explanation: string; by: string } | null>(null);
  const [aiSuggestions, setAiSuggestions] = useState<CodeSuggestionItem[] | null>(null);
  const aiInput = useRef<HTMLTextAreaElement>(null);
  const aiComposing = useRef(false);

  // Clear stale AI suggestions if the user switches language.
  useEffect(() => { setAiSuggestions(null); }, [language, notebook]);

  const switchToAi = (prefill?: string) => {
    if (!canAi) return;
    setAiProblem('');
    if (prefill !== undefined) setAiIntent(prefill);
    setMode('ai');
    requestAnimationFrame(() => aiInput.current?.focus());
  };

  const switchToCode = () => {
    setAiProblem('');
    setMode('code');
    requestAnimationFrame(() => input.current?.focus());
  };

  const generateWithAi = async (intentText: string, baseCode?: string) => {
    const cleaned = intentText.trim();
    if (!shell.codeAssist || !cleaned || aiBusy) return;
    setAiBusy(true);
    setAiProblem('');
    try {
      const res = await shell.codeAssist({
        projectId,
        mode: 'generate',
        language,
        intent: cleaned,
        ...(baseCode?.trim() ? { currentCode: baseCode } : {}),
        ...(notebook ? { notebook } : {}),
        locale: uiLocale(),
      });
      if (res.code?.trim()) {
        setDraft(res.code);
        setAiNote({
          explanation: res.explanation || cleaned,
          by: res.model ? `${res.backendName} · ${res.model}` : res.backendName,
        });
        setAiIntent('');
        setMode('code');
        requestAnimationFrame(() => input.current?.focus());
      } else {
        setAiProblem(uiText("The live session could not be reached."));
      }
    } catch (err) {
      setAiProblem(err instanceof Error ? err.message : uiText("The live session could not be reached."));
    } finally {
      setAiBusy(false);
    }
  };

  const fetchAiSuggestions = async () => {
    if (!shell.codeAssist || suggestBusy) return;
    setSuggestBusy(true);
    setAiProblem('');
    try {
      const res = await shell.codeAssist({
        projectId,
        mode: 'suggest',
        language,
        ...(draft.trim() ? { currentCode: draft } : {}),
        ...(notebook ? { notebook } : {}),
        locale: uiLocale(),
      });
      if (res.suggestions?.length) {
        setAiSuggestions(res.suggestions);
      }
    } catch (err) {
      setAiProblem(err instanceof Error ? err.message : uiText("The live session could not be reached."));
    } finally {
      setSuggestBusy(false);
    }
  };

  const applyAiSuggestion = (item: CodeSuggestionItem) => {
    setDraft(item.code);
    setAiNote({ explanation: item.intent || item.label, by: uiText("AI next steps") });
    setMode('code');
    requestAnimationFrame(() => input.current?.focus());
  };

  const nlDetected = canAi && mode === 'code' && looksLikeNaturalLanguage(draft);
  const lines = Math.min(small ? 8 : 14, draft.split('\n').length);
  const cleanBar = !showLanguage && !kernel;
  const shownChips: QuickIntentChip[] = aiSuggestions
    ? aiSuggestions.map(s => ({ label: s.label, intent: s.intent, code: s.code, fromAi: true }))
    : quickChips;
  const activeError = aiProblem || problem;

  const modeSwitch = canAi && (
    <div className="nb-compose-modes" role="tablist" aria-label={uiText("AI")}>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'code'}
        title={uiText("Switch to Code mode")}
        onClick={switchToCode}
      >
        <Icon name="code" size={12} />
        {!tight && <span>{uiText("Code")}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'ai'}
        title={uiText("Switch to AI natural-language mode")}
        onClick={() => switchToAi()}
      >
        <Icon name="spark" size={12} />
        <span>{uiText("AI")}</span>
      </button>
    </div>
  );

  return <form
    className={'nb-composer' + (small ? ' small' : '')}
    onSubmit={event => {
      event.preventDefault();
      if (mode === 'ai') void generateWithAi(aiIntent, draft);
      else onRun();
    }}
    onKeyDown={event => {
      if (canAi && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'i') {
        event.preventDefault();
        if (mode === 'code') switchToAi(nlDetected ? stripAiPrefix(draft) : undefined);
        else switchToCode();
      }
    }}
  >
    {jobNotice}
    <div className={'nb-new' + (cleanBar ? ' clean' : '') + (mode === 'ai' ? ' ai-mode' : '')}>
      <div className="nb-gutter" aria-hidden="true"><span className="nb-number"> </span></div>
      {note && <p className="nb-compose-note">{note}</p>}

      {mode === 'code' && aiNote && draft.trim() && (
        <div className="nb-ai-banner">
          <Icon name="spark" size={12.5} />
          <strong>{uiText("AI generated")}</strong>
          <span className="nb-ai-banner-by">{aiNote.by}</span>
          <span className="nb-ai-banner-text" title={aiNote.explanation}>{aiNote.explanation}</span>
          {canAi && (
            <button type="button" className="nb-ai-banner-btn" onClick={() => switchToAi('')}>
              {uiText("Refine with AI")}
            </button>
          )}
          <button type="button" className="nb-ai-banner-x" aria-label={uiText("Dismiss")} onClick={() => setAiNote(null)}>×</button>
        </div>
      )}

      {mode === 'ai' ? (
        <div className="nb-ai-pane">
          <div className="nb-ai-chips" role="group" aria-label={uiText("AI next steps")}>
            {shownChips.map((chip, idx) => (
              <button
                key={idx}
                type="button"
                className={'nb-ai-chip' + (chip.fromAi ? ' llm' : '')}
                disabled={aiBusy}
                title={chip.intent}
                onClick={() => {
                  if (chip.code) applyAiSuggestion({ label: chip.label, intent: chip.intent, code: chip.code });
                  else {
                    setAiIntent(chip.intent);
                    void generateWithAi(chip.intent, draft);
                  }
                }}
              >
                {chip.fromAi && <Icon name="spark" size={11} />}
                <span>{chip.label}</span>
              </button>
            ))}
            <button
              type="button"
              className="nb-ai-chip refresh"
              disabled={suggestBusy || aiBusy}
              onClick={() => void fetchAiSuggestions()}
            >
              <Icon name="spark" size={11} />
              <span>{suggestBusy ? uiText("Thinking…") : uiText("AI next steps")}</span>
            </button>
          </div>
          <textarea
            ref={aiInput}
            className="nb-ai-input"
            rows={Math.min(4, Math.max(1, aiIntent.split('\n').length))}
            value={aiIntent}
            disabled={aiBusy}
            aria-label={uiText("Switch to AI natural-language mode")}
            placeholder={uiText("Describe the analysis or chart you want — AI writes runnable {0} code…", languageName[language])}
            onChange={e => setAiIntent(e.target.value)}
            onCompositionStart={() => { aiComposing.current = true; }}
            onCompositionEnd={() => { aiComposing.current = false; }}
            onKeyDown={e => {
              if (aiComposing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void generateWithAi(aiIntent, draft);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                switchToCode();
              }
            }}
          />
        </div>
      ) : (
        <CodeBox
          handle={input}
          value={draft}
          onChange={text => { setDraft(text); if (!text.trim()) setAiNote(null); }}
          language={language}
          wrap
          lines={lines}
          label={uiText("New {0} cell, run in {1}", languageName[language], runsIn(language, own))}
          placeholder={placeholder}
          onRun={onRun}
          complete={complete}
        />
      )}

      <div className="nb-compose-foot">
        {modeSwitch}
        {showLanguage && <LanguageChip language={language} own={own} onLanguage={l => { setLanguage(l); input.current?.focus(); }} />}
        {kernel}
        {nlDetected && (
          <button
            type="button"
            className="nb-ai-detect-btn"
            disabled={aiBusy}
            onClick={() => void generateWithAi(stripAiPrefix(draft))}
          >
            <Icon name="spark" size={12} />
            <span>{aiBusy ? uiText("Generating…") : uiText("Generate {0} with AI", languageName[language])}</span>
          </button>
        )}
        {mode === 'ai' && shell.draftAgent && !tight && (
          <button
            type="button"
            className="text-button nb-ai-agent-link"
            onClick={() => shell.draftAgent?.(projectId, aiIntent.trim() || uiText("Help with the next analysis step in this {0} notebook.", languageName[language]))}
          >
            {uiText("Ask Agent panel")} ↗
          </button>
        )}
        {mode === 'code' && !nlDetected && <small>{uiText("Shift+Enter to run")}</small>}
        {onExpand && mode === 'code' && (
          <button type="button" className="nb-compose-expand" aria-label={uiText("Write code in large editor")} title={uiText("Write code in large editor")} onClick={onExpand}>
            <Icon name="expand" size={13} />
          </button>
        )}
        {running && <button type="button" className="secondary" onClick={onInterrupt}>{uiText("Interrupt")}</button>}
        {mode === 'ai' ? (
          <button type="submit" className="primary nb-ai-go-btn" disabled={aiBusy || !aiIntent.trim()}>
            <Icon name="spark" size={12} stroke={2} />
            <span>{aiBusy ? uiText("Generating…") : uiText("Generate")}</span>
          </button>
        ) : (
          <button type="submit" className="primary" disabled={busy || aiBusy || !draft.trim()}>
            <Icon name="run" size={12} stroke={2} />
            {busy ? uiText("Sending…") : uiText("Run")}
          </button>
        )}
      </div>
    </div>
    {activeError && <p className="inline-error" role="alert">{activeError}</p>}
  </form>;
}

export { FormSwitch, type NotebookForm } from './ui-notebook-form.js';
import type { NotebookForm } from './ui-notebook-form.js';
const prompts: Record<Language, [string, string]> = { r: ['>', '+'], python: ['>>>', '...'] };

// Anchor each prompt to a source line. The browser can wrap it without moving the
// next prompt up or inserting marks or extra newlines into copied code.
function PromptCode({ code, language }: { code: string; language: Language }) {
  const text = code.replace(/\n+$/, ''), [first, rest] = prompts[language];
  const ref = useRef<HTMLElement>(null), { highlight } = useShell();
  useLayoutEffect(() => {
    const lines = text.split('\n');
    const marks = lines.map(() => first);
    for (const s of statements(text, language)) for (let line = s.from + 1; line <= s.to; line++) marks[line - 1] = rest;
    const show = (fragment: DocumentFragment) => {
      let line = 0;
      const prompt = () => {
        const mark = document.createElement('span');
        mark.className = 'nbc-prompt';
        mark.setAttribute('aria-hidden', 'true');
        mark.dataset.prompt = marks[line++] ?? first;
        return mark;
      };
      fragment.prepend(prompt());
      // Highlight the whole cell, including multi-line strings. A newline may
      // sit inside a token or by itself between two tokens.
      const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        const end = node.data.indexOf('\n');
        if (end < 0) continue;
        if (end + 1 < node.length) node.splitText(end + 1);
        node.after(prompt());
      }
      ref.current?.replaceChildren(fragment);
    };
    const plain = document.createDocumentFragment();
    // Avoid repeatedly splitting the remaining text of a long unhighlighted cell.
    lines.forEach((part, i) => plain.append(i === lines.length - 1 ? part : part + '\n'));
    show(plain);
    let live = true;
    highlight?.(text, language).then(fragment => { if (live && fragment) show(fragment); }, () => {});
    return () => { live = false; };
  }, [text, language, first, rest, highlight]);
  return <pre className="nbc-input"><code ref={ref} /></pre>;
}

// A live plot can also open in Plots. Its original record stays usable inline after the
// session ends, when Plots no longer lists it.
function ConsolePlot({ client, projectId, cell, output, number, onPlot }: { client: UiClient; projectId: string; cell: Cell; output: Output; number?: number; onPlot?: (cellId: string, plot: number) => void }) {
  return <div className="nbc-plot">
    {onPlot && <button type="button" className="text-button nbc-plot-line" title={uiText("Show it in Plots")} onClick={() => onPlot(cell.cellId, output.plot!)}>
      <Icon name="chart" size={13} />{number ? uiText("Plot {0}", number) : uiText("Plot")} {uiText("· Open in Plots")}
    </button>}
    <Plot client={client} projectId={projectId} cell={cell} output={output} label={uiText("Plot drawn by {0}", cell.purpose ?? uiText("this cell"))} />
  </div>;
}

// A process can die before sending a structured error. Its last diagnostic can then be
// part of ordinary console output. Only collect excerpts when the person asks for help.
function helpDraft(cell: Cell) {
  const excerpt = (s: string, limit: number) => {
    const chars = Array.from(s);
    if (chars.length <= limit) return s;
    const first = Math.floor(limit / 3);
    return chars.slice(0, first).join('') + '\n[… excerpt omitted …]\n' + chars.slice(first - limit).join('');
  };
  const messages = cell.outputs.filter(o => o.kind !== 'plot');
  const error = messages.findLast(o => o.kind === 'error' && o.text)?.text;
  const output = error || messages.map(o => o.text).join('');
  const diagnostic = !error && output.match(/^(?:Error(?: in |:)|Traceback \()/m);
  const detail = diagnostic ? output.slice(diagnostic.index) : output;
  const status = cell.state === 'error' ? 'failed' : cell.state === 'unknown' ? uiText("has an unknown outcome") : uiText("did not run");
  return [
    `This ${languageName[cell.language]} cell ${status}${cell.placeId ? ' on ' + cell.placeId : ''}. Explain why and suggest a safe next step. Do not rerun it or change files.`,
    `Rho cell ${cell.cellId}${cell.version ? ' · ' + cell.version : ''}`,
    cell.problem && excerpt(cell.problem, notebookViewLimits.helpOutputChars),
    detail && 'Recorded output:\n' + excerpt(detail.trimEnd(), notebookViewLimits.helpOutputChars),
    cell.cut && 'Rho did not retain the full output.',
    'Code:\n' + excerpt(cell.code.trimEnd(), notebookViewLimits.helpCodeChars),
  ].filter(Boolean).join('\n\n');
}
function CellHelp({ cell, projectId }: { cell: Cell; projectId: string }) {
  const { draftAgent } = useShell();
  if (!draftAgent || !['error', 'unknown', 'not-run'].includes(cell.state)) return null;
  return <button className="nb-help" type="button" title={uiText("Review the code and output in an editable draft before sending")}
    onClick={() => draftAgent(projectId, helpDraft(cell))}><Icon name="chat" size={14} />
    {cell.state === 'error' ? uiText("Ask Agent about this error") : uiText("Ask Agent about this cell")}
  </button>;
}

// One cell as the console shows it. A cell someone else ran says who, and why, as a comment.
function ConsoleCell({ cell, author, who, client, projectId, now, plotNumber, onConversation, onPlot }: {
  cell: Cell; author: Author; who: (by: string) => Author; client: UiClient; projectId: string; now: number; plotNumber: (cellId: string, plot: number) => number | undefined; onConversation: (id: string) => void; onPlot?: (cellId: string, plot: number) => void;
}) {
  const interrupted = cell.interrupt ? uiText("Interrupted by {0}", who(cell.interrupt.by).name === 'You' ? 'you' : who(cell.interrupt.by).name) : null;
  const command = <PromptCode code={cell.code} language={cell.language} />;
  const install = cell.by === me && cell.changeId.startsWith('plot-install-') && cell.purpose;
  return <div className={'nbc-cell ' + cell.state + ' ' + cell.language} id={'cell-' + cell.cellId}>
    {author.name !== 'You' && <p className="nbc-who"># {author.conversationId ? <button className="text-button" title={author.title ? (uiText("Open") + " ") + author.title : undefined} onClick={() => onConversation(author.conversationId!)}>{author.name}</button> : author.name}{cell.purpose ? ' · ' + cell.purpose : ''}</p>}
    {install ? <details className="nbc-install"><summary>{install}</summary>{command}</details> : command}
    {cell.outputs.map((output, i) => output.kind === 'plot'
      ? <ConsolePlot key={i} client={client} projectId={projectId} cell={cell} output={output} number={plotNumber(cell.cellId, output.plot!)} onPlot={onPlot} />
      : <pre key={i} className={'nbc-out ' + output.kind}>{(output.text ?? '').replace(/\n$/, '')}</pre>)}
    {(cell.saved ?? []).map(saved => <p key={saved.number} className="nbc-quiet"># {uiText("Saved")} {saved.path}{saved.figure ? (" " + uiText("· {0} marks bound", saved.figure.bound.toLocaleString())) : saved.figureProblem ? (" " + uiText("· kept as a picture: {0}", saved.figureProblem)) : ''}</p>)}
    {cell.cut && <p className="nbc-quiet">{uiText("Only the first")} {sizeText(cell.kept)} {uiText("of the")} {sizeText(cell.bytes)} {uiText("it printed were kept.")}</p>}
    {cell.state === 'running' && <p className="nbc-state running"><span className="pulse-dot" aria-hidden="true" />{uiText("Running")} {durationText(now - Date.parse(cell.startedAt ?? cell.queuedAt))}</p>}
    {cell.state === 'queued' && <p className="nbc-state">{uiText("Waiting for the cell before it")}</p>}
    {(interrupted || cell.state === 'not-run' || cell.state === 'unknown' || (cell.problem && cell.state !== 'error' && cell.state !== 'interrupted')) &&
      <p className="nbc-state">{interrupted ?? (cell.state === 'not-run' ? uiText("Not run") : cell.state === 'unknown' ? uiText("Outcome unknown") : cell.problem)}</p>}
    {cell.state === 'error' && cell.problem && <p className="nbc-state failed">{cell.problem}</p>}
    <CellHelp cell={cell} projectId={projectId} />
  </div>;
}
function ConsoleMark({ session, edge, who, checkpoint }: { checkpoint?: Checkpoint; session: Session; edge: 'start' | 'end'; who: (by: string) => Author }) {
  const name = languageName[session.language];
  if (edge === 'start') { const by = who(session.startedBy).name; return <p className="nbc-mark">{session.version ? versionOf(session) : name + (" " + uiText("session"))} {uiText("started")}{session.place ? ' ' + whereOf(session) : ''} {uiText("· by")} {by === 'You' ? uiText("you") : by} {uiText("at")} {at(session.startedAt)}</p>; }
  return <p className={'nbc-mark ended' + (session.ending === 'stopped' ? '' : ' problem')}>{name} {uiText("session ended at")} {at(session.endedAt!)} · {endedHow(session, who, checkpoint)}.</p>;
}
// The sessions above the console: language switch, session state, compute target, Interrupt, Stop, and Clear.
function ConsoleBar({ langChip, sessions, asking, onInterrupt, onStop, onClear, place, picker, onSessions, toolbar }: { langChip?: ReactNode; picker?: ReactNode; sessions: Partial<Record<Language, Session>>; asking: string; onInterrupt: (language: Language) => void; onStop: (session: Session) => void; onClear?: () => void; place?: React.ReactNode; onSessions?: () => void; toolbar?: Toolbar }) {
  const live = languages.filter(l => sessions[l] && sessions[l]!.state !== 'ended');
  const state = (text: string) => onSessions ? <button className="text-button nbc-bar-state" title={uiText("Show the sessions")} onClick={onSessions}>{text}</button> : text;
  const content = <>
    <div className="nbc-bar-lead" data-toolbar-lead="">
      {langChip}
      {picker}
      {picker && live.filter(l => sessions[l]?.state === 'busy').map(l =>
        <button key={l} className="text-button" disabled={asking.startsWith('interrupt:')} onClick={() => onInterrupt(l)}>{uiText("Interrupt")} {languageName[l]}</button>)}
      {!picker && !live.length && <span className="nbc-bar-session off"><span className="nb-dot" aria-hidden="true" />{state(uiText("No live session"))}</span>}
      {!picker && live.map(l => { const s = sessions[l]!; return <span key={l} className={'nbc-bar-session ' + s.state}>
        <span className="nb-dot" aria-hidden="true" />{state([versionOf(s), whereOf(s), s.state === 'busy' ? uiText("running") : s.state === 'starting' ? uiText("starting") : uiText("idle")].filter(Boolean).join(' · '))}
        {s.state === 'busy' && <button className="text-button" disabled={asking.startsWith('interrupt:')} onClick={() => onInterrupt(l)}>{uiText("Interrupt")}</button>}
        {!onSessions && <button className="text-button nbc-stop" disabled={asking === 'stop:' + s.sessionId} title={uiText("End the {0} session; its values are gone", languageName[l])} onClick={() => onStop(s)}>{uiText("Stop")}</button>}
      </span>; })}
      {place}
    </div>
    {onClear && <button className="text-button nbc-clear" title={uiText("Clear the console (Ctrl+L); the sessions keep their values")} onClick={onClear}>{uiText("Clear")}</button>}
  </>;
  return toolbar ? <>{toolbar(content)}</> : <div className="nbc-bar">{content}</div>;
}

// The prompt: uses CodeBox for live R/Python autocompletion, syntax highlighting and matching
// brackets. Enter runs finished code (or accepts an open completion) and goes on to another line
// in unfinished code; Shift+Enter adds a line and ⌘/Ctrl+Enter runs whatever is there; ↑ and ↓
// step through history when no completion menu is open; Esc interrupts; Ctrl+L clears the view.
function ConsolePrompt({ language, setLanguage, showLanguage = true, draft, setDraft, note, problem, busy, running, input, history, onRun, onInterrupt, onClear, own, complete }: {
  own?: boolean; showLanguage?: boolean;
  language: Language; setLanguage: (l: Language) => void; draft: string; setDraft: (text: string) => void; note: string; problem: string; busy: boolean; running: boolean;
  input: React.RefObject<CodeBoxHandle | null>; history: Array<{ code: string; language: Language }>; onRun: (code: string) => void; onInterrupt: () => void; onClear: () => void;
  complete?: (line: string) => Promise<Completions | null>;
}) {
  const [back, setBack] = useState<{ at: number; kept: string } | null>(null);
  const lines = draft.split('\n').length, [first, rest] = prompts[language];
  const recall = (at: number) => {
    const kept = back?.kept ?? draft;
    if (at >= history.length) { setBack(null); setDraft(kept); return; }
    const item = history[at]!;
    setBack({ at, kept }); setLanguage(item.language); setDraft(item.code);
  };
  // A command brought back and not yet changed moves through the history from any line.
  const browsing = !!back && history[back.at]?.code === draft;
  const send = (text = draft) => { const code = text.replace(/\s+$/, ''); if (code.trim()) { setBack(null); onRun(code); } };
  const onEnter = (value: string, cursor: number) => {
    if (!unfinished(value, language) && cursor === value.length) { send(value); return true; }
    return false;
  };
  const onHistory = (direction: 'up' | 'down', value: string, cursor: number) => {
    if (direction === 'up' && (browsing || !value.slice(0, cursor).includes('\n')) && history.length) {
      recall(Math.max(0, (back?.at ?? history.length) - 1));
      return true;
    }
    if (direction === 'down' && back && (browsing || !value.slice(cursor).includes('\n'))) {
      recall(back.at + 1);
      return true;
    }
    return false;
  };
  const onCancel = () => { if (!running) return false; onInterrupt(); return true; };
  return <div className={'nbc-prompt-row ' + language}>
    {note && <p className="nbc-quiet">{note}</p>}
    <div className="nbc-prompt-line">
      {showLanguage && <LanguageChip language={language} own={own} onLanguage={l => { setLanguage(l); input.current?.focus(); }} />}
      <pre className="nbc-prompt" aria-hidden="true">{[first, ...Array(lines - 1).fill(rest)].join('\n')}</pre>
      <CodeBox handle={input} value={draft} onChange={text => { setBack(null); setDraft(text); }} language={language} lines={lines} label={uiText("{0} prompt", languageName[language])}
        onRun={() => send()} onEnter={onEnter} onHistory={onHistory} onClear={onClear} onCancel={onCancel} complete={complete} />
      {busy && <span className="nbc-busy">{uiText("Sending…")}</span>}
    </div>
    {problem && <p className="inline-error" role="alert">{problem}</p>}
  </div>;
}

// The box that scrolls the cells: a Studio view scrolls itself; on the page, the nearest box that
// scrolls, or the document itself.
function scrollerOf(element: HTMLElement | null): Element {
  const view = element?.closest('.nb-view');
  if (view) return view;
  for (let at = element?.parentElement; at; at = at.parentElement) if (/(auto|scroll)/.test(getComputedStyle(at).overflowY) && at.scrollHeight > at.clientHeight) return at;
  return document.scrollingElement ?? document.documentElement;
}

type Row = { at: number; order: number; key: string } & ({ cell: Cell; earlier: Cell[] } | { session: Session; edge: 'start' | 'end' });

// Where each cell stands in a notebook. A cell run in place of another (`replaces`) stands where
// that one stood, and so on back to the first run there; the newest run is the one shown, with the
// earlier ones behind it, oldest first. Re-running after a session ends belongs to the new
// session: it stands at its actual time, leaving the old session's cells where they ran.
export function inPlace(cells: Cell[]) {
  const byId = new Map(cells.map(c => [c.cellId, c])), first = new Map<string, string>(), runs = new Map<string, Cell[]>();
  for (const cell of cells) {
    let at = cell;
    for (let steps = 0; at.replaces && byId.get(at.replaces)?.sessionId === cell.sessionId && steps < cells.length; steps++) at = byId.get(at.replaces)!;
    first.set(cell.cellId, at.cellId);
    const list = runs.get(at.cellId); if (list) list.push(cell); else runs.set(at.cellId, [cell]);
  }
  return {
    shown: [...runs].map(([place, list]) => ({ place, at: byId.get(place)!.queuedAt, cell: list.at(-1)!, earlier: list.slice(0, -1) })),
    // The cell shown where this one stands: itself, or the run that took its place.
    shownFor: (cellId: string) => runs.get(first.get(cellId) ?? '')?.at(-1)?.cellId ?? cellId,
  };
}

// The Notebook as a view of a Studio page. In a conversation's Studio it shows that
// conversation's part of the sessions: the sessions its Agent ran cells in, with every cell
// run there (the person's too, since they share the values), and the person's own cells since
// the conversation began, up to the moment the Studio shows. On the person's own pages it shows
// the sessions whole. A wide view has the sessions, values and plots beside the cells; a narrow
// one folds them above.
export interface Prepared { key: string; language: Language; code: string; note: string }
// The variables and plots leave its side when the page shows them in views of their own.
export interface Beside { variables?: boolean; plots?: boolean }
// On a page of views the Notebook is one of the sessions' views and leaves the rest to the others:
// a plot opens in the Plots view, the sessions' state in the Sessions view and a value in its own
// view (onObject), so it keeps no plots, variables or sessions of its own beside the cells.
export interface Linked {
  viewId?: string;
  plot(cellId: string, plot: number): void;
  sessions(): void;
  openSession?(notebook: string | null, language: Language): void;
  selection?: { language: Language; taken(): void };
}
// The page that shows the notebook may have a bar of its own for a view's controls (a Studio view's
// header). Given the session's controls, it returns them placed there; without one they stay under
// the new cell.
export type Toolbar = (controls: ReactNode) => ReactNode;
// `notebook` makes the view one notebook among several, each with R and Python sessions of its
// own: it lists the cells run in it and runs its own in its sessions. Without it the view is the
// project's notebook, whose sessions the Agent works in unless it names another. A notebook shown
// in several views (split, or on several pages) is one notebook. In a conversation's record the
// view lists that conversation's cells wherever they ran and names a notebook of another
// (`notebooks`: identity to name).
export type NotebookNames = Readonly<Record<string, string>>;
export function SessionPane({ client, snapshot, prepared, onTaken, onConversation, onObject, beside, linked, toolbar, form, scope, shell, notebook, notebooks }: { toolbar?: Toolbar; client: UiClient; snapshot: UiSnapshot; prepared?: Prepared | null; onTaken?: () => void; onConversation?: (id: string) => void; onObject?: (language: Language, name: string, notebook?: string) => void; scope?: SessionScope; shell?: KernelShell; beside?: Beside; linked?: Linked; form?: NotebookForm; notebook?: string | null; notebooks?: NotebookNames }) {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false), [tight, setTight] = useState(false), [shown, setShown] = useState(0);
  // A view the shell hides or moves leaves the page and loses its scroll; each time it shows at
  // a new size it counts, so a reader who was at the newest cell returns there.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    let lastWidth = 0;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width;
      if (!width) return;
      if (Math.abs(width - lastWidth) > 1) {
        lastWidth = width;
        setShown(n => n + 1);
      }
      setWide(width >= notebookViewLimits.wideViewPx);
      setTight(width < notebookViewLimits.tightViewPx);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return withShell(shell, <WithFacts snapshot={snapshot}><div className="nb-view" ref={box}>
    <NotebookBody client={client} snapshot={snapshot} onConversation={onConversation ?? (() => {})} compact={!wide} tight={tight} inView shown={shown} prepared={prepared} onTaken={onTaken} onObject={onObject} beside={beside} linked={linked} toolbar={toolbar} form={form} scope={scope} notebook={notebook} notebooks={notebooks} />
  </div></WithFacts>);
}

// The Notebook as a page of its own, or inside a view. The page that shows it may give it the
// application's code highlighting.
export function NotebookPage({ shell, ...props }: Parameters<typeof NotebookBody>[0] & { shell?: KernelShell }) {
  return withShell(shell, <WithFacts snapshot={props.snapshot}><NotebookBody {...props} /></WithFacts>);
}
function NotebookBody({ client, snapshot, onConversation, onObject, sessionLinks, scope, compact: narrow = false, tight = false, inView = false, shown = 0, prepared, onTaken, beside = {}, linked, toolbar, form = 'notebook', notebook, notebooks }: {
  sessionLinks?: Pick<Linked, 'openSession' | 'sessions'>;
  toolbar?: Toolbar; client: UiClient; snapshot: UiSnapshot; onConversation: (id: string) => void; onObject?: (language: Language, name: string, notebook?: string) => void; compact?: boolean; tight?: boolean; inView?: boolean; shown?: number; prepared?: Prepared | null; onTaken?: () => void; beside?: Beside; linked?: Linked; form?: NotebookForm;
  scope?: SessionScope; notebook?: string | null; notebooks?: NotebookNames }) {
  const shell = useShell();
  const projectId = snapshot.project.id;
  // Linked to the other views, the cells take the whole view at any width.
  const compact = narrow || !!linked;
  const [modal, setModal] = useState<CodeModalRequest | null>(null);
  const { read, off, problem, again } = useKernel(client, projectId, (snapshot.kernelCursor ?? snapshot.cursor));
  const { places, setPlaces } = usePlaces(client, projectId, (snapshot.kernelCursor ?? snapshot.cursor));
  const who = useAuthors(snapshot);
  // The notebook's own cells; a conversation's record lists its cells wherever they ran.
  const cells = useMemo(() => { const scoped = scopedCells(read?.cells ?? [], scope); return notebook ? scoped.filter(c => c.notebook === notebook) : scope ? scoped : scoped.filter(c => !c.notebook); }, [read, notebook, scope?.principal, scope?.since, scope?.at, scope?.cellIds]);
  // In a conversation's record, where a cell of another notebook was run.
  const elsewhere = (cell: Cell) => notebook || !cell.notebook ? undefined : notebooks?.[cell.notebook] ?? uiText("Another notebook");
  const latest = useMemo(() => latestSessions(read, notebook ?? null), [read, notebook]);
  const checkpoints = useMemo(() => latestCheckpoints(read, notebook ?? null, places?.use), [read, notebook, places]);
  // The other views follow the notebook the person shows, presses or runs a cell in.
  const mark = () => { if (!scope) showNotebook(notebook ?? null); };
  useEffect(() => { if (!scope) firstNotebook(notebook ?? null); }, [notebook, scope]);
  const [language, setLanguage] = useState<Language | null>(null);
  // With no cells yet, reconnect the composer to the sole live language in this notebook.
  const onlyPython = latest.python && latest.python.state !== 'ended' && (!latest.r || latest.r.state === 'ended');
  const shownLanguage: Language = language ?? cells.at(-1)?.language ?? (!scope && onlyPython ? 'python' : 'r');
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [runProblem, setRunProblem] = useState('');
  const [asking, setAsking] = useState('');
  const [cleared, setCleared] = useState(0);
  const [askProblem, setAskProblem] = useState('');
  const pending = useRef<{ code: string; language: Language; changeId: string } | null>(null);
  // An explicit session switch keeps unfinished code with its original language.
  // An ordinary language toggle still lets someone correct a pasted cell's language.
  const parked = useRef<{ language: Language; draft: string; note: string } | null>(null);
  function chooseLanguage(next: Language, selecting = false) {
    if (next !== shownLanguage && (selecting || parked.current?.language === next)) {
      const restore = parked.current;
      parked.current = draft ? { language: shownLanguage, draft, note } : null;
      setDraft(restore?.language === next ? restore.draft : '');
      setNote(restore?.language === next ? restore.note : '');
      setRunProblem('');
    }
    setLanguage(next);
  }
  const selection = linked?.selection;
  useLayoutEffect(() => {
    if (!selection) return;
    chooseLanguage(selection.language, true);
    mark();
    selection.taken();
    void again();
  }, [selection]);
  function updateDraft(text: string) {
    if (text) setLanguage(current => current ?? shownLanguage);
    else setNote('');
    setDraft(text);
  }
  // Both the console's prompt and the notebook's new cell are code boxes with live completion.
  const input = useRef<CodeBoxHandle>(null), newCell = useRef<CodeBoxHandle>(null);
  const toInput = () => requestAnimationFrame(() => { if (newCell.current) { newCell.current.focus(); newCell.current.scrollIntoView(); } else if (input.current) { input.current.focus(); input.current.scrollIntoView(); } });
  const list = useRef<HTMLOListElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const running = cells.some(c => c.state === 'running');
  // Code another view puts here waits in the line for the person to check and run.
  useEffect(() => {
    if (!prepared) return;
    setLanguage(prepared.language); setDraft(prepared.code); setNote(prepared.note); setRunProblem(''); onTaken?.();
    toInput();
  }, [prepared?.key]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!running) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [running]);

  // The list in time: each cell, and where a session started or ended among them. At one instant
  // a session that ended comes first and the one that started next (an Agent starting its own
  // session again with another program does both at once); one that started and ended then shows
  // its start before its end.
  // A notebook shows each cell where it stands; the console is the transcript, every run in turn.
  const placed = useMemo(() => inPlace(cells), [cells]);
  const rows = useMemo(() => {
    const out: Row[] = form === 'console' ? cells.map(cell => ({ at: Date.parse(cell.queuedAt), order: 2, key: cell.cellId, cell, earlier: [] }))
      : placed.shown.map(p => ({ at: Date.parse(p.at), order: 2, key: p.place, cell: p.cell, earlier: p.earlier }));
    const first = out[0]?.at ?? Infinity, until = scope?.at ?? Infinity;
    for (const session of read?.sessions ?? []) {
      const has = cells.some(c => c.sessionId === session.sessionId);
      if (!scope && (session.notebook ?? null) !== (notebook ?? null)) continue;
      if ((scope || notebook) && !has) continue;
      if (session.ending !== 'not-started' && (has || Date.parse(session.startedAt) >= first)) out.push({ at: Date.parse(session.startedAt), order: 1, key: session.sessionId + ':start', session, edge: 'start' });
      if (session.endedAt && Date.parse(session.endedAt) <= until && (has || Date.parse(session.endedAt) >= first)) out.push({ at: Date.parse(session.endedAt), order: session.endedAt === session.startedAt ? 3 : 0, key: session.sessionId + ':end', session, edge: 'end' });
    }
    return out.sort((a, b) => a.at - b.at || a.order - b.order);
  }, [cells, placed, form, read?.sessions, scope?.at]);
  useEffect(() => { if (shown && inView && page.current?.offsetWidth) mark(); }, [shown]);

  // A new cell, and output arriving in the last one, stay in view while the reader is at the end.
  // A cell run again where it stands, further up, moves nothing.
  const last = form === 'console' ? cells.at(-1) : placed.shown.at(-1)?.cell;
  const tail = last ? `${form === 'console' ? cells.length : placed.shown.length}:${last.cellId}:${last.state}:${last.outputs.length}:${last.kept}` : '';
  const atEnd = useRef(true);
  // Only the reader's own moves (wheel, touch, keys, the scroll bar) decide whether they are at the
  // end; the browser keeping their place as content grows, or a view taken off the page, does not.
  useEffect(() => {
    const scroller = scrollerOf(page.current);
    const target = scroller === document.scrollingElement ? window : scroller;
    let input = 0;
    const moved = () => { input = Date.now(); };
    const track = () => { if (Date.now() - input < 1000 && scroller.isConnected && scroller.clientHeight) atEnd.current = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 160; };
    const events = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;
    for (const name of events) target.addEventListener(name, moved, { passive: true });
    target.addEventListener('scroll', track, { passive: true });
    return () => { for (const name of events) target.removeEventListener(name, moved); target.removeEventListener('scroll', track); };
  }, [!!read]);
  // The person's own cell sits above the composer, which stays at the foot of the page. A view
  // shown again returns to the newest cell when the reader had been there.
  useEffect(() => { if (tail && atEnd.current) requestAnimationFrame(() => { const scroller = scrollerOf(page.current); scroller.scrollTo({ top: scroller.scrollHeight }); }); }, [tail, shown, compact, form]);
  // A cell asked for from another page or view opens here in place of the newest one, in the
  // Notebook on screen that lists it, and is marked for a moment.
  const askedCell = useAskedCell();
  const [reveal, setReveal] = useState<{ cellId: string }>();
  useEffect(() => {
    if (!read || (narrow && !inView) || !page.current?.offsetWidth) return;
    const cellId = takeCell(id => cells.some(c => c.cellId === id), projectId, linked?.viewId);
    if (!cellId) return;
    atEnd.current = false;
    setReveal({ cellId });
  }, [read, narrow, askedCell, shown, cells, projectId, linked?.viewId]);
  useLayoutEffect(() => {
    if (!reveal) return;
    // A rerun keeps its earlier code under the latest cell. Wait for the
    // earlier runs to expand, then scroll to the requested version itself.
    const frame = requestAnimationFrame(() => {
      const element = page.current?.querySelector<HTMLElement>(`[id="cell-${reveal.cellId}"]`);
      if (!element) return;
      element.scrollIntoView({ block: 'start' });
      element.classList.remove('flash'); void element.offsetWidth; element.classList.add('flash');
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);
  // Output that grows after it is drawn (highlighted code, a plot read later) keeps the newest
  // cell in view for a reader who was there.
  useEffect(() => {
    const element = page.current;
    if (!element) return;
    const observer = new ResizeObserver(() => { if (atEnd.current && element.isConnected) { const scroller = scrollerOf(element); scroller.scrollTo({ top: scroller.scrollHeight }); } });
    observer.observe(element);
    return () => observer.disconnect();
  }, [!!read, compact, form]);

  async function run(code: string, lang: Language): Promise<string> {
    if (!code.trim() || busy) return '';
    if (pending.current?.code !== code || pending.current.language !== lang) pending.current = { code, language: lang, changeId: 'notebook-' + crypto.randomUUID() };
    setBusy(true); setRunProblem(''); mark();
    try {
      await call(client, 'kernel.run', { projectId, language: lang, code, changeId: pending.current.changeId, ...(notebook ? { notebook } : {}) });
      pending.current = null; setDraft(''); setNote(''); atEnd.current = true; void again();
      return '';
    } catch (error) {
      const msg = failure(error);
      setRunProblem(msg);
      return msg;
    }
    finally { setBusy(false); }
  }
  // A cell run where it stands: a new cell in the same notebook and language, in that one's place.
  // Sending it again after a failure names the same cell, so it is not run twice.
  const sent = useRef(new Map<string, { code: string; changeId: string }>());
  async function runInPlace(cell: Cell, code: string) {
    let asked = sent.current.get(cell.cellId);
    if (asked?.code !== code) sent.current.set(cell.cellId, asked = { code, changeId: 'notebook-' + crypto.randomUUID() });
    mark();
    try {
      await call(client, 'kernel.run', { projectId, language: cell.language, code, changeId: asked.changeId, replaces: cell.cellId, ...(cell.notebook ? { notebook: cell.notebook } : {}) });
      sent.current.delete(cell.cellId); void again(); return '';
    } catch (error) {
      // A service older than this page runs no cell in place and says so of the field: the code
      // runs as a new cell at the end, as it did there.
      const refusal = (error as { error?: { kind?: string; details?: { problems?: Array<{ keyword?: string; fix?: string }> } } }).error;
      if (refusal?.kind !== 'invalid' || !refusal.details?.problems?.some(problem => problem.keyword === 'additionalProperties' && problem.fix?.includes('"replaces"'))) return failure(error);
      try {
        await call(client, 'kernel.run', { projectId, language: cell.language, code, changeId: asked.changeId, ...(cell.notebook ? { notebook: cell.notebook } : {}) });
        sent.current.delete(cell.cellId); atEnd.current = true; void again(); return '';
      } catch (second) { return failure(second); }
    }
  }
  // The names the live session offers after the line being typed. With no session to ask, or one
  // that is running a cell, the values it listed last are offered by the name being typed.
  const completeIn = (lang: Language, of: string | undefined) => async (line: string): Promise<Completions | null> => {
    const got = await call(client, 'kernel.complete', { projectId, language: lang, line, ...(of ? { notebook: of } : {}) }).catch(() => null);
    if (got?.state === 'shown') return got.items.length ? { from: got.from, items: got.items } : null;
    const word = line.match(/[A-Za-z_.][\w.]*$/)?.[0] ?? '';
    const fallbackVars = latestSessions(read, of ?? null)[lang]?.variables?.length ? latestSessions(read, of ?? null)[lang]!.variables : latestCheckpoints(read, of ?? null, places?.use)[lang]?.variables ?? [];
    const names = word ? fallbackVars.filter(v => v.name.startsWith(word) && v.name !== word) : [];
    return names.length ? { from: line.length - word.length, items: names.map(v => ({ label: v.name, type: 'variable' })) } : null;
  };
  const completeCell = (cell: Cell) => completeIn(cell.language, cell.notebook);
  // Interrupting names the cell running now and stopping names the session, so neither reaches
  // a later one.
  async function interrupt(lang: Language) {
    const cell = cells.find(c => c.language === lang && c.state === 'running');
    if (!cell) return;
    setAsking('interrupt:' + cell.cellId); setAskProblem('');
    try { await call(client, 'kernel.interrupt', { projectId, cellId: cell.cellId }); void again(); }
    catch (error) { setAskProblem(failure(error)); }
    finally { setAsking(''); }
  }
  async function stop(session: Session) {
    const name = languageName[session.language];
    const saves = session.state === 'idle' && (session.variables.length + session.variablesOmitted) > 0;
    if (!window.confirm(saves ? uiText("Stop the {0} session? Serializable values within the checkpoint limit will be saved and restored on the next {1} cell.", name, name) : uiText("Stop the {0} session{1}? The values defined in it are gone; the next {2} cell starts a new session.", name, session.place ? ' on ' + session.place.label : '', name))) return;
    setAsking('stop:' + session.sessionId); setAskProblem('');
    try { await call(client, 'kernel.stop', { projectId, sessionId: session.sessionId }); void again(); }
    catch (error) { setAskProblem(failure(error)); }
    finally { setAsking(''); }
  }
  const plots = useMemo(() => cells.flatMap(cell => cell.outputs.filter(o => o.kind === 'plot').map(output => ({ cell, output }))).slice(-notebookViewLimits.railPlots).reverse(), [cells]);
  // A cell gone to is brought into view and marked for a moment.
  const show = (cellId: string) => {
    const shown = placed.shownFor(cellId);
    const element = page.current?.querySelector<HTMLElement>(`[id="cell-${shown}"]`) ?? document.getElementById('cell-' + shown);
    if (!element) return;
    element.scrollIntoView({ block: 'start', behavior: 'smooth' });
    element.classList.remove('flash'); void element.offsetWidth; element.classList.add('flash');
  };
  const relations = useRelations(cells, read?.sessions);
  // A cell says its language only in a notebook that holds cells of both.
  const mixed = useMemo(() => new Set(cells.map(c => c.language)).size > 1, [cells]);
  // A value named here opens as a value of this notebook's session.
  const openObject = onObject && ((language: Language, name: string) => onObject(language, name, notebook ?? undefined));

  if (off) return <p className="nb-empty-line">{problem}</p>;
  // The line to run waits for now during a replay.
  const composing = (scope?.at ?? null) === null;
  // Where the language's next cell runs, when the project names any server.
  const placeChip = <PlaceChip client={client} projectId={projectId} language={shownLanguage} session={latest[shownLanguage]} places={places} onChanged={setPlaces} />;
  const available = (read?.sessions ?? []).filter(s => s.state !== 'ended');
  const currentSession = latest[shownLanguage];
  const navigation = linked ?? sessionLinks;
  const sessionChip = navigation && (linked || available.length > 0) && <SessionChip omitLanguage={!!toolbar} language={shownLanguage} session={currentSession} checkpoint={checkpoints[shownLanguage]}
    sessions={available} names={notebooks} linked={navigation} />;
  const toolbarLanguageChip = toolbar ? <LanguageChip language={shownLanguage} own={!!notebook} onLanguage={l => {
    chooseLanguage(l);
    requestAnimationFrame(() => (form === 'console' ? input.current : newCell.current)?.focus());
  }} /> : null;
  // A server default is not a running session. Offer the matching allocation at
  // the point where Run would otherwise submit another job on the same server.
  const elsewhereOnSlurm = navigation?.openSession && (!currentSession || currentSession.state === 'ended')
    ? available.filter(s => s.language === shownLanguage && s.place?.slurm && s.place.placeId === places?.use[shownLanguage])
    : [];
  const existing = elsewhereOnSlurm[0];
  const failedStart = currentSession?.ending === 'not-started' && currentSession.problem;
  const activeTargetId = places?.use[shownLanguage] ?? 'local';
  const remoteFailure = !scope && places && (!currentSession || currentSession.state === 'ended')
    ? (currentSession?.ending === 'not-started' && currentSession.place
      ? { placeId: currentSession.place.placeId, label: currentSession.place.label, message: currentSession.problem || uiText("Could not start session on {0}.", currentSession.place.label) }
      : currentSession?.ending === 'disconnected' && currentSession.place
        ? { placeId: currentSession.place.placeId, label: currentSession.place.label, message: uiText("The connection to {0} was lost.", currentSession.place.label) }
        : runProblem && activeTargetId !== 'local'
          ? { placeId: activeTargetId, label: places.places.find(p => p.placeId === activeTargetId)?.label ?? activeTargetId, message: runProblem }
          : null)
    : null;
  const jobNotice = remoteFailure
    ? <HostRecoveryBar
        client={client}
        projectId={projectId}
        places={places!}
        onPlaces={setPlaces}
        failedPlaceId={remoteFailure.placeId}
        failedLabel={remoteFailure.label}
        errorMessage={remoteFailure.message}
        language={shownLanguage}
        retrying={busy}
        onRetry={draft.trim() ? () => void run(draft, shownLanguage) : undefined}
        onAfterSwitch={() => { setRunProblem(''); if (draft.trim()) void run(draft, shownLanguage); }}
      />
    : !scope && failedStart && (form === 'console' || !cells.length || !rows.some(row => 'session' in row && row.session === currentSession && row.edge === 'end'))
    ? <p className="inline-error" role="alert">{failedStart}</p>
    : existing && <div className="nb-job-notice">
    <span>{uiText("Run starts a new Slurm job.")}</span>
    {elsewhereOnSlurm.length === 1
      ? <button type="button" className="text-button" onClick={() => navigation?.openSession?.(existing.notebook ?? null, existing.language)}>
        {uiText("Open")} {existing.jobId ? (uiText("job") + " ") + existing.jobId : languageName[existing.language]} {uiText("in")} {notebookName(existing.notebook, notebooks)}
      </button>
      : <span>{uiText("Choose from")} {elsewhereOnSlurm.length} {uiText("live sessions to reuse a job.")}</span>}
  </div>;
  const barred = composing && form === 'notebook' && toolbar ? toolbar(<div className="nb-kernel" role="group" aria-label={uiText("The session the next cell runs in")}>
    {toolbarLanguageChip}
    {sessionChip}
    {placeChip}
  </div>) : null;
  const kernel = toolbar ? undefined : <>{sessionChip}{placeChip}</>;
  const openCellModal = (cell: Cell, authorName: string, editable: boolean, initialDraft?: string) => {
    setModal({ mode: 'cell', cell, authorName, editable, initialDraft });
  };
  const openComposerModal = () => {
    setModal({ mode: 'composer', language: shownLanguage, initialDraft: draft });
  };
  const narrowGuide = (tight && shell.maximizePane && !shell.paneMaximized) ? (
    <div className="nb-narrow-guide" role="status">
      <span className="nb-narrow-guide-copy">
        <strong>{uiText("Compact view")}</strong>
        <span>· {uiText("Click code to open in large editor")}</span>
      </span>
      <button type="button" className="nb-guide-btn" onClick={() => shell.maximizePane?.()}>
        <Icon name="expand" size={12} stroke={2} />
        <span>{uiText("Maximize pane")}</span>
      </button>
    </div>
  ) : null;
  const quickChips = useMemo(
    () => buildQuickIntentChips(shownLanguage, latest[shownLanguage], checkpoints[shownLanguage], cells.at(-1)),
    [shownLanguage, latest, checkpoints, cells],
  );
  const composer = (small: boolean) => composing && <Composer projectId={projectId} notebook={notebook} own={!!notebook} small={small} tight={tight} showLanguage={!toolbar} jobNotice={jobNotice} language={shownLanguage} setLanguage={chooseLanguage} draft={draft} setDraft={updateDraft} busy={busy} problem={runProblem} note={note} onRun={() => void run(draft, shownLanguage)}
    running={latest[shownLanguage]?.state === 'busy'} onInterrupt={() => void interrupt(shownLanguage)} input={newCell} placeholder={composerPlaceholder(shownLanguage, !!shell.codeAssist, tight)} kernel={kernel} complete={completeIn(shownLanguage, notebook ?? undefined)} onExpand={openComposerModal} quickChips={quickChips} />;
  const codeModal = modal && (
    <CodeWorkbenchModal
      request={modal}
      projectId={projectId}
      notebook={notebook}
      onClose={() => setModal(null)}
      onSyncComposerDraft={updateDraft}
      onChangeComposerLanguage={l => chooseLanguage(l)}
      onRunCell={composing ? runInPlace : undefined}
      onRunNew={composing ? run : undefined}
      complete={completeIn}
      onObject={openObject}
    />
  );
  const nothing = scope?.at != null ? uiText("No cells by then.")
    : !scope && currentSession && currentSession.state !== 'ended'
      ? [languageName[shownLanguage], currentSession.state === 'starting' ? uiText("is starting") : currentSession.state === 'busy' ? uiText("is busy") : uiText("is ready"),
        whereOf(currentSession), currentSession.jobId && (uiText("· Job") + " ") + currentSession.jobId].filter(Boolean).join(' ')
    : notebook ? uiText("Nothing has run in this notebook yet. It has R and Python sessions of its own, which its first cell of each language starts; values of the other notebooks are not here.") : scope ? uiText("No cells in this conversation yet. What you run here runs in the sessions you share with the Agent.") : uiText("Nothing has run in the live sessions yet. What you run here runs in the sessions you share with the Agent.");
  // In a narrow view the cells take the whole view; the sessions and their values fold above them.
  const live = languages.filter(l => latest[l] && latest[l]!.state !== 'ended' && (!scope || cells.some(c => c.sessionId === latest[l]!.sessionId)));
  // A value named in a cell opens while that cell's session is live; with an ended session its
  // values are gone, and the same name in a newer session is another value.
  const current = new Set(languages.map(l => latest[l]).filter(session => session && session.state !== 'ended').map(session => session!.sessionId));
  // Plots of the live sessions are numbered as the Plots view counts them.
  const plotNumbers = new Map((read?.cells ?? []).filter(c => current.has(c.sessionId)).flatMap(c => c.outputs.filter(o => o.kind === 'plot').map(o => c.cellId + ':' + o.plot)).map((key, i) => [key, i + 1]));
  const plotNumber = (cellId: string, plot: number) => plotNumbers.get(cellId + ':' + plot);
  const paneState = !read ? (problem ? 'error' : 'loading') : cells.length ? 'ready' : 'empty';
  // The console: the cells as one transcript, each prompt with what it printed, and the prompt
  // under the last of them. Cleared output leaves this view only.
  if (form === 'console') {
    const history = cells.filter(c => c.by === me && !c.changeId.startsWith('plot-install-')).map(c => ({ code: c.code.replace(/\n+$/, ''), language: c.language }));
    const shownRows = rows.filter(row => row.at > cleared);
    return <div className="nb-console" data-rho-view-state={paneState} ref={page} onPointerDownCapture={mark} onFocusCapture={mark} onMouseUp={event => {
      if (!composing || window.getSelection()?.toString() || (event.target as HTMLElement).closest('button, a, textarea, .cm-editor, summary, img, .nbc-plot')) return;
      input.current?.focus();
    }}>
      <ConsoleBar langChip={composing ? toolbarLanguageChip : null} picker={composing && linked ? sessionChip : null} sessions={latest} asking={asking} onInterrupt={l => void interrupt(l)} onStop={session => void stop(session)} onClear={composing ? () => setCleared(rows.at(-1)?.at ?? Date.now()) : undefined} place={composing ? <>{!linked && sessionChip}{placeChip}</> : undefined} onSessions={linked?.sessions} toolbar={toolbar} />
      {problem && <p className="inline-error" role="alert">{problem}</p>}
      {askProblem && <p className="inline-error" role="alert">{askProblem}</p>}
      <div className="nbc-log" role="log" aria-label={uiText("Console")}>
        {!read ? <p className="nbc-quiet">{uiText("Reading the live sessions…")}</p>
          : !cells.length ? <p className="nbc-quiet">{nothing}</p> : null}
        {read && read.omitted > 0 && cleared === 0 && <p className="nbc-quiet">{read.omitted} {uiText("earlier")} {read.omitted === 1 ? uiText("cell is") : uiText("cells are")} {uiText("kept but not shown.")}</p>}
        {cleared > 0 && <p className="nbc-quiet">{uiText("Earlier output is cleared from this view; the sessions keep their values.")} <button className="text-button" onClick={() => setCleared(0)}>{uiText("Show it again")}</button></p>}
        <PlotSessions.Provider value={composing ? read : null}>{shownRows.map(row => 'cell' in row
          ? <ConsoleCell key={row.key} cell={row.cell} author={who(row.cell.by)} who={who} client={client} projectId={projectId} now={now} plotNumber={plotNumber} onConversation={onConversation} onPlot={current.has(row.cell.sessionId) ? linked?.plot : undefined} />
          : <ConsoleMark key={row.key} session={row.session} edge={row.edge} who={who} checkpoint={checkpoints[row.session.language]} />)}</PlotSessions.Provider>
      </div>
      {composing && jobNotice}
      {composing && <ConsolePrompt own={!!notebook} showLanguage={!toolbar} language={shownLanguage} setLanguage={chooseLanguage} draft={draft} setDraft={updateDraft} note={note} problem={runProblem} busy={busy} input={input} history={history}
        running={latest[shownLanguage]?.state === 'busy'} onRun={code => void run(code, shownLanguage)} onInterrupt={() => void interrupt(shownLanguage)} onClear={() => setCleared(rows.at(-1)?.at ?? Date.now())} complete={completeIn(shownLanguage, notebook ?? undefined)} />}
    </div>;
  }
  if (compact) return <div className={'nb-page compact' + (linked ? ' linked' : '') + (narrow ? '' : ' roomy') + (tight ? ' tight' : '')} data-rho-view-state={paneState} ref={page} onPointerDownCapture={mark} onFocusCapture={mark}>
    {barred}
    <div className="nb-main">
      {narrowGuide}
      {problem && <p className="inline-error" role="alert">{problem}</p>}
      {live.length > 0 && !beside.variables && !linked && <details className="nb-strip">
        <summary>{live.map(l => <span key={l} className={'nb-strip-session ' + latest[l]!.state}><span className="nb-dot" aria-hidden="true" />{versionOf(latest[l]!)} · {latest[l]!.state === 'busy' ? uiText("running") : latest[l]!.state} · {latest[l]!.variables.length} {latest[l]!.variables.length === 1 ? uiText("value") : uiText("values")}</span>)}</summary>
        <Variables sessions={Object.fromEntries(live.map(l => [l, latest[l]]))} onObject={openObject} relations={relations.bySession} onCell={show} />
      </details>}
      {!read ? <p className="nb-empty-line">{uiText("Reading the live sessions…")}</p>
        : !cells.length ? <p className="nb-empty-line">{nothing}</p>
        : <ol className="nb-cells" ref={list}><PlotSessions.Provider value={composing ? read : null}>{rows.map(row => 'cell' in row
          ? <CellView key={row.key} cell={row.cell} earlier={row.earlier} reveal={reveal} elsewhere={elsewhere(row.cell)} author={who(row.cell.by)} who={who} client={client} projectId={projectId} now={now} onRun={composing ? runInPlace : undefined} complete={completeCell} onConversation={onConversation} onObject={current.has(row.cell.sessionId) ? openObject : undefined} relations={relations.bySession.get(row.cell.sessionId)} onCell={show} onPlot={linked && current.has(row.cell.sessionId) ? linked.plot : undefined} plotNumber={plotNumber} mixed={mixed} tight={tight} onOpenModal={openCellModal} />
          : <Mark key={row.key} session={row.session} edge={row.edge} who={who} checkpoint={checkpoints[row.session.language]} />)}</PlotSessions.Provider></ol>}
      {read && read.omitted > 0 && linked && <p className="nb-note">{read.omitted} {uiText("earlier")} {read.omitted === 1 ? uiText("cell is") : uiText("cells are")} {uiText("kept but not shown.")}</p>}
      {askProblem && <p className="inline-error" role="alert">{askProblem}</p>}
      {composer(!narrow ? false : true)}
    </div>
    {codeModal}
  </div>;
  return <div className={'nb-page' + (inView ? ' in-view' : '')} data-rho-view-state={paneState} ref={page} onPointerDownCapture={mark} onFocusCapture={mark}>
    {barred}
    <div className="nb-main">
      {narrowGuide}
      {problem && <p className="inline-error" role="alert">{problem}</p>}
      {!read ? <p className="nb-empty-line">{uiText("Reading the live sessions…")}</p>
        : !cells.length ? inView ? <p className="nb-empty-line">{nothing}</p> : <div className="nb-empty">
          <h2>{uiText("Nothing has run here yet")}</h2>
          <p>{uiText("When the Agent runs R or Python in this project's live sessions, each cell shows here with its purpose, its code, what it printed, its plots and the values it left. Your own cells run in the same sessions, so you can look at what the Agent made.")}</p>
        </div>
        : <ol className="nb-cells" ref={list}><PlotSessions.Provider value={composing ? read : null}>{rows.map(row => 'cell' in row
          ? <CellView key={row.key} cell={row.cell} earlier={row.earlier} reveal={reveal} elsewhere={elsewhere(row.cell)} author={who(row.cell.by)} who={who} client={client} projectId={projectId} now={now} onRun={composing ? runInPlace : undefined} complete={completeCell} onConversation={onConversation} onObject={current.has(row.cell.sessionId) ? openObject : undefined} relations={relations.bySession.get(row.cell.sessionId)} onCell={show} mixed={mixed} tight={tight} onOpenModal={openCellModal} />
          : <Mark key={row.key} session={row.session} edge={row.edge} who={who} checkpoint={checkpoints[row.session.language]} />)}</PlotSessions.Provider></ol>}
      {read && read.omitted > 0 && <p className="nb-note">{read.omitted} {uiText("earlier")} {read.omitted === 1 ? uiText("cell is") : uiText("cells are")} {uiText("kept but not shown.")}</p>}
      {composer(false)}
    </div>
    {codeModal}
    <aside className="nb-rail" aria-label={uiText("Live sessions")}>
      <section className="nb-rail-section" aria-labelledby="nb-sessions">
        <header><h2 id="nb-sessions">{uiText("Sessions")}</h2></header>
        {languages.map(l => <SessionRow key={l} language={l} session={latest[l]} asking={asking} onInterrupt={() => void interrupt(l)} onStop={session => void stop(session)} />)}
        {askProblem && <p className="inline-error" role="alert">{askProblem}</p>}
      </section>
      {!beside.variables && <Variables sessions={latest} onObject={openObject} relations={relations.bySession} onCell={show} />}
      {plots.length > 0 && !beside.plots && <section className="nb-rail-section" aria-labelledby="nb-plots">
        <header><h2 id="nb-plots">{uiText("Plots")}</h2></header>
        <div className="nb-thumbs">{plots.map(({ cell, output }) => <RailPlot key={cell.cellId + ':' + output.plot} client={client} projectId={projectId} cell={cell} output={output} onShow={() => show(cell.cellId)} />)}</div>
      </section>}
    </aside>
  </div>;
}

// The newest session of each language of one notebook (null: the project's own).
export function latestSessions(read: Read | null, notebook: string | null = null) {
  const out: Partial<Record<Language, Session>> = {};
  for (const s of read?.sessions ?? []) if ((s.notebook ?? null) === notebook && (!out[s.language] || s.startedAt > out[s.language]!.startedAt)) out[s.language] = s;
  return out;
}

// Active saved checkpoints of one notebook (null: the project's own), by language.
export function latestCheckpoints(read: Read | null, notebook: string | null = null, use?: Partial<Record<Language, string>>, inactive = false) {
  const out: Partial<Record<Language, Checkpoint>> = {};
  for (const c of read?.checkpoints ?? []) {
    if (use && (c.place?.placeId ?? 'local') !== (use[c.language] ?? 'local')) continue;
    if ((c.notebook ?? null) === notebook && (c.autoRestore || inactive)) {
      if (!out[c.language] || c.createdAt > out[c.language]!.createdAt) out[c.language] = c;
    }
  }
  return out;
}

// The plots the live sessions of the shown notebook drew, as a view of their own: the newest at the
// size of the view, the ones before it to step back through. A new plot comes forward as it is
// drawn. Plots of an ended session stay with their cells in the Notebook.
export const plotsPaneLimits = { plots: 24 };
// A plot another view asks for comes forward here; "Show the cell" brings forward the Notebook that
// lists its cell (onCell), or scrolls to it where the page shows it.
export function PlotsPane({ client, snapshot, shell, onCell, notebooks, notebook, viewId }: { client: UiClient; snapshot: UiSnapshot; shell?: KernelShell; onCell?: (cellId: string, notebook?: string | null) => void; notebooks?: NotebookNames; notebook?: string | null; viewId?: string }) {
  return withShell(shell, <WithFacts snapshot={snapshot}><Plots client={client} snapshot={snapshot} onCell={onCell} notebooks={notebooks} notebook={notebook} viewId={viewId} /></WithFacts>);
}
function Plots({ client, snapshot, onCell, notebooks, notebook: givenNotebook, viewId }: { client: UiClient; snapshot: UiSnapshot; onCell?: (cellId: string, notebook?: string | null) => void; notebooks?: NotebookNames; notebook?: string | null; viewId?: string }) {
  const projectId = snapshot.project.id;
  const { read, off, problem } = useKernel(client, projectId, (snapshot.kernelCursor ?? snapshot.cursor));
  const who = useAuthors(snapshot);
  const shownNotebook = useShownNotebook();
  const notebook = givenNotebook !== undefined ? givenNotebook : shownNotebook;
  const all = useMemo(() => {
    const live = new Set((read?.sessions ?? []).filter(s => s.state !== 'ended' && (s.notebook ?? null) === notebook).map(s => s.sessionId));
    return (read?.cells ?? []).filter(cell => live.has(cell.sessionId)).flatMap(cell => cell.outputs.filter(o => o.kind === 'plot').map(output => ({ key: cell.cellId + ':' + output.plot, cell, output })));
  }, [read, notebook]);
  const plots = all.slice(-plotsPaneLimits.plots);
  const newest = plots.at(-1)?.key ?? '';
  const [chosen, setChosen] = useState<string | null>(null);
  const [retained, setRetained] = useState<{ cellId: string; plot: number } | null>(null);
  useLayoutEffect(() => setChosen(null), [newest]);
  const asked = useAskedPlot();
  useLayoutEffect(() => {
    if (!asked || !read) return;
    const has = (cellId: string, plot: number) => plots.some(p => p.key === cellId + ':' + plot);
    const taken = takePlot(has, projectId, viewId);
    if (!taken) return;
    // A timeline selection can be older than the live strip or belong to an
    // ended session. Never substitute the newest plot for that exact request.
    setRetained(has(taken.cellId, taken.plot) ? null : taken);
    setChosen(taken.cellId + ':' + taken.plot);
  }, [asked, all, read, projectId, viewId]);
  const index = Math.max(0, chosen ? plots.findIndex(p => p.key === chosen) : plots.length - 1), shown = plots[index];
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => { strip.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [shown?.key]);
  if (off || (problem && !read)) return <div className="nb-pane" data-rho-view-state="error"><p className="nb-empty-line">{problem}</p></div>;
  if (!read) return <div className="nb-pane" data-rho-view-state="loading"><p className="nb-empty-line">{uiText("Reading the live sessions…")}</p></div>;
  if (retained) return <div className="nb-pane nb-plots">
    <header className="nb-plots-head">{uiText("Saved plot")} <button className="text-button" onClick={() => { setRetained(null); setChosen(null); }}>{uiText("Back to live plots")}</button></header>
    <figure className="nb-plots-fit"><PlotPreview key={retained.cellId + ':' + retained.plot} client={client} projectId={projectId} cellId={retained.cellId} plot={retained.plot} label={uiText("Saved plot")}/></figure>
  </div>;
  const pick = <NotebookPick sessions={read.sessions} checkpoints={read.checkpoints} shown={notebook} names={notebooks} />;
  if (!shown) return <div className="nb-pane" data-rho-view-state="empty">{pick && <header className="nb-plots-head">{pick}</header>}<p className="nb-empty-line">{uiText("No plots in the live sessions")}{notebook ? (" " + uiText("of this notebook")) : ''} {uiText("yet. What R and Python draw shows here, the newest first.")}</p></div>;
  // A cell is named by its purpose, else by its code's first line.
  const label = (cell: Cell) => cell.purpose ?? (cell.code.split('\n').find(line => line.trim())?.trim() || uiText("{0} cell {1}", languageName[cell.language], cell.number));
  const step = (by: number) => setChosen(plots[Math.min(plots.length - 1, Math.max(0, index + by))]!.key);
  const cell = onCell || document.getElementById('cell-' + shown.cell.cellId) ? shown.cell.cellId : null;
  return <div className="nb-pane nb-plots" data-rho-view-state="ready" onKeyDown={event => { if (event.key === 'ArrowLeft') step(-1); else if (event.key === 'ArrowRight') step(1); }}>
    <header className="nb-plots-head">
      {pick}
      <div className="nb-plots-nav">
        <button className="text-button" disabled={index === 0} aria-label={uiText("Previous plot")} onClick={() => step(-1)}><Icon name="back" size={14} /></button>
        <span>{all.length - plots.length + index + 1} {uiText("of")} {all.length}</span>
        <button className="text-button nb-next" disabled={index === plots.length - 1} aria-label={uiText("Next plot")} onClick={() => step(1)}><Icon name="back" size={14} /></button>
      </div>
      <p className="nb-plots-from" title={label(shown.cell)}><span className={'nb-lang ' + shown.cell.language}>{languageName[shown.cell.language]}</span> {shown.cell.number} · {label(shown.cell)} · {who(shown.cell.by).name} · {at(shown.cell.queuedAt)}</p>
      {cell && <button className="text-button" onClick={() => onCell ? onCell(cell, notebook) : document.getElementById('cell-' + cell)?.scrollIntoView({ block: 'start', behavior: 'smooth' })}>{uiText("Show the cell")}</button>}
    </header>
    <PlotFit client={client} projectId={projectId} cell={shown.cell} output={shown.output} label={uiText("Plot drawn by {0}", label(shown.cell))} />
    {shown.output.figureProblem && <PlotSessions.Provider value={read}><PlotIssue key={shown.key} client={client} projectId={projectId} cell={shown.cell} problem={shown.output.figureProblem} /></PlotSessions.Provider>}
    {plots.length > 1 && <div className="nb-plots-strip" ref={strip} role="group" aria-label={uiText("Plots")}>
      {plots.map((plot, i) => <PlotThumb key={plot.key} client={client} projectId={projectId} cell={plot.cell} output={plot.output} current={i === index} label={label(plot.cell)} onShow={() => setChosen(plot.key)} />)}
    </div>}
    {all.length > plots.length && <p className="nb-note">{uiText("The")} {plotsPaneLimits.plots} {uiText("newest plots are here; earlier ones stay with their cells in the Notebook.")}</p>}
  </div>;
}
function PlotFit({ client, projectId, cell, output, label }: { client: UiClient; projectId: string; cell: Cell; output: Output; label: string }) {
  const { src, problem } = usePlot(client, projectId, cell.cellId, output.plot!);
  const picture = <figure className="nb-plots-fit" data-rho-view-state={src ? 'ready' : 'loading'}>{src ? <img src={src} alt={label} /> : <span className="nb-plot-wait" aria-label={uiText("Reading the plot")} />}</figure>;
  const described = useFigure(client, projectId, cell, output, label, picture, true);
  if (problem) return <p className="nb-note" data-rho-view-state="error">{uiText("This plot could not be read.")} {problem}</p>;
  return described ? <div className="nb-plots-figure">{described}</div> : picture;
}
function PlotThumb({ client, projectId, cell, output, current, label, onShow }: { client: UiClient; projectId: string; cell: Cell; output: Output; current: boolean; label: string; onShow: () => void }) {
  const { src } = usePlot(client, projectId, cell.cellId, output.plot!);
  return <button className="nb-plots-thumb" aria-current={current} title={label} onClick={onShow}>{src ? <img src={src} alt={label} /> : <span className="nb-plot-wait" />}</button>;
}
