import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { endedHow, languageName, languages, latestCheckpoints, latestSessions, useAuthors, useKernel, type Cell, type NotebookNames, type Session } from './ui-kernel-read.js';
import { showNotebook, useShownNotebook } from './ui-notebook-target.js';
import { notebookName } from './ui-notebook-pick.js';
import { slurmSummary, PlaceChip, usePlaces, HostRecoveryBar, formatHeartbeatAge } from './ui-servers.js';
import { formatMiB, parseMetricCount, SessionResources, SlurmRemaining, type ResourceSample } from './ui-session-resources.js';
import { bytesText } from './ui-variables.js';
import { Icon } from './ui-icons.js';
import { call, clock, durationText, environmentOf, when, type UiClient, type UiSnapshot } from './ui-base.js';

// The processes behind the live sessions: each notebook has an R and a Python session of its own,
// which its cells run in (the project's own notebook is the one the Agent and a script's line use
// unless they name another). Stopping an idle session keeps a bounded checkpoint of its
// serializable values; Restore brings them back and Restart / Start clean begins a fresh session.
// Reading the sessions never starts one.
type Language = Session['language'];
export const sessionsPaneLimits = { ended: 12 };
const failure = (error: unknown) => error instanceof Error ? error.message : uiText("The live session could not be reached.");
const stateWords = { starting: 'Starting', idle: 'Idle', busy: 'Running', ended: 'Ended' } as const satisfies Record<Session['state'], string>;
const live = (s?: Session) => s && s.state !== 'ended' ? s : undefined;
const clampPct = (ratio: number) => Math.max(0, Math.min(100, Number.isFinite(ratio) ? ratio * 100 : 0));
function clockElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function SessionsPane({ client, snapshot, onCell, onFork, onOpenSession, notebooks, canSample }: {
  canSample?: boolean; onFork?: (book: string) => void; client: UiClient; snapshot: UiSnapshot;
  onOpenSession?: (book: string | null, language: Language) => void;
  onCell?: (cellId: string, notebook?: string | null) => void; notebooks?: NotebookNames;
}) {
  const projectId = snapshot.project.id;
  const { read, off, problem, again } = useKernel(client, projectId, (snapshot.kernelCursor ?? snapshot.cursor));
  const { places, setPlaces } = usePlaces(client, projectId, (snapshot.kernelCursor ?? snapshot.cursor));
  const who = useAuthors(snapshot);
  const shownNotebook = useShownNotebook();
  // The project's notebook, then each notebook on the project's pages or with a live session or saved checkpoint.
  const books = useMemo(() => [...new Set<string | null>([null, ...Object.keys(notebooks ?? {}), ...(read?.sessions ?? []).filter(s => s.state !== 'ended').map(s => s.notebook ?? null), ...(read?.checkpoints ?? []).map(c => c.notebook ?? null)])], [read, notebooks]);
  const latest = useMemo(() => new Map(books.map(book => [book, latestSessions(read, book)])), [read, books]);
  const checkpoints = useMemo(() => new Map(books.map(book => [book, latestCheckpoints(read, book, places?.use, true)])), [read, books, places]);
  const [asking, setAsking] = useState(''), [askProblem, setAskProblem] = useState('');
  const [startFailures, setStartFailures] = useState<Record<string, { placeId: string; label: string; message: string }>>({});
  const [samples, setSamples] = useState<Record<string, ResourceSample>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(Date.now());
  const onSample = useCallback((sid: string, sample: ResourceSample) => {
    setSamples(prev => (prev[sid]?.at === sample.at ? prev : { ...prev, [sid]: sample }));
  }, []);
  const busy = (read?.sessions ?? []).some(s => s.state === 'busy' || s.state === 'starting');
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), busy ? 1000 : 30000); return () => clearInterval(t); }, [busy]);
  if (off) return <div className="nb-pane nb-procs" data-rho-view-state="error"><p className="nb-empty-line">{problem}</p></div>;
  if (!read) return <div className="nb-pane nb-procs" data-rho-view-state="loading"><p className="nb-empty-line">{problem || uiText("Reading the live sessions…")}</p></div>;
  const cells = read.cells, several = books.length > 1;
  const named = (book: string | null) => notebookName(book, notebooks);
  const of = (book: string | null) => several ? uiText(" of {0}", named(book)) : '';
  const allLive = books.flatMap(b => languages.map(l => live(latest.get(b)?.[l])).filter((s): s is Session => !!s));
  const runningCount = allLive.filter(s => s.state === 'busy' || s.state === 'starting').length;
  const liveSamples = allLive.map(s => samples[s.sessionId]).filter((x): x is ResourceSample => !!x);
  const sampledRssBytes = liveSamples.reduce((sum, s) => sum + (s.rssBytes ?? 0), 0);
  const sampledCpuPct = liveSamples.reduce((sum, s) => sum + (s.cpuPercent ?? 0), 0);
  const totalHeldBytes = allLive.reduce((sum, s) => sum + s.variables.reduce((vSum, v) => vSum + v.bytes, 0), 0);
  const totalValues = allLive.reduce((sum, s) => sum + s.variables.length + s.variablesOmitted, 0);
  const firstNodeSample = liveSamples.find(s => parseMetricCount(s.nodeMemTotal) !== null || parseMetricCount(s.nodeCpuTotal) !== null);
  const nodeMemUsed = parseMetricCount(firstNodeSample?.nodeMemAlloc);
  const nodeMemTotal = parseMetricCount(firstNodeSample?.nodeMemTotal);
  const nodeCpuUsed = parseMetricCount(firstNodeSample?.nodeCpuAlloc);
  const nodeCpuTotal = parseMetricCount(firstNodeSample?.nodeCpuTotal);
  const configuredSlurm = (places?.places ?? []).filter(p => !!p.slurm);
  const slurmMemMiB = configuredSlurm.reduce((sum, p) => sum + (p.slurm?.memoryMiB ?? 0), 0);
  const slurmCpus = configuredSlurm.reduce((sum, p) => sum + (p.slurm?.cpus ?? 0), 0);
  const heroMemValue = liveSamples.some(s => s.rssBytes !== undefined)
    ? formatMiB(sampledRssBytes / 1048576)
    : totalHeldBytes > 0
      ? bytesText(totalHeldBytes)
      : slurmMemMiB > 0
        ? formatMiB(slurmMemMiB)
        : '0 B';
  const heroMemSub = liveSamples.some(s => s.rssBytes !== undefined)
    ? (nodeMemUsed !== null && nodeMemTotal !== null ? uiText("kernels · {0} free of {1}", formatMiB(nodeMemTotal - nodeMemUsed), formatMiB(nodeMemTotal)) : uiText("RSS across {0} remote {1}", liveSamples.length, liveSamples.length === 1 ? uiText("kernel") : uiText("kernels")))
    : totalHeldBytes > 0
      ? uiText("held · {0} {1}", totalValues, totalValues === 1 ? uiText("value") : uiText("values"))
      : slurmMemMiB > 0
        ? uiText("Slurm quota · {0}", configuredSlurm.map(p => p.slurm!.partition).join(', '))
        : uiText("no memory allocated");
  const heroMemPct = liveSamples.some(s => s.rssBytes !== undefined) && nodeMemTotal
    ? clampPct((sampledRssBytes / 1048576) / nodeMemTotal)
    : liveSamples.some(s => s.rssBytes !== undefined) && slurmMemMiB
      ? clampPct((sampledRssBytes / 1048576) / slurmMemMiB)
      : totalHeldBytes > 0 ? Math.min(100, Math.max(8, Math.log2(totalHeldBytes / 1024 + 1) * 5)) : 0;
  const heroCpuValue = liveSamples.some(s => s.cpuPercent !== undefined)
    ? uiText("{0} cores", (sampledCpuPct / 100).toFixed(1))
    : slurmCpus > 0
      ? `${slurmCpus} ${slurmCpus === 1 ? 'CPU' : 'CPUs'}`
      : uiText("{0} active", runningCount);
  const heroCpuSub = liveSamples.some(s => s.cpuPercent !== undefined)
    ? (nodeCpuUsed !== null && nodeCpuTotal !== null ? uiText("by kernels · {0} of {1} cores allocated", nodeCpuUsed, nodeCpuTotal) : uiText("{0}% total runner CPU", Math.round(sampledCpuPct)))
    : slurmCpus > 0
      ? uiText("next allocation · {0} min", configuredSlurm[0]!.slurm!.minutes)
      : places?.places.length
        ? uiText("{0} remote {1} configured", places.places.length, places.places.length === 1 ? uiText("server") : uiText("servers"))
        : uiText("local compute ready");
  const heroCpuPct = liveSamples.some(s => s.cpuPercent !== undefined)
    ? clampPct((sampledCpuPct / 100) / Math.max(1, nodeCpuTotal ?? slurmCpus ?? 1))
    : runningCount > 0 ? Math.min(100, runningCount * 28) : 0;
  function openSession(session: Session) {
    if (session.state === 'ended') {
      setAskProblem(session.problem || uiText("The session ended before it could open."));
      return;
    }
    const book = session.notebook ?? null;
    showNotebook(book);
    onOpenSession?.(book, session.language);
  }
  async function interrupt(cell: Cell) {
    setAsking('interrupt:' + cell.cellId); setAskProblem('');
    try { await call(client, 'kernel.interrupt', { projectId, cellId: cell.cellId }); void again(); }
    catch (error) { setAskProblem(failure(error)); }
    finally { setAsking(''); }
  }
  async function stop(session: Session, restart = false) {
    const name = uiText("{0} session", languageName[session.language]) + of(session.notebook ?? null);
    const request = places?.places.find(p => p.placeId === session.place?.placeId)?.slurm;
    const saves = !restart && session.state === 'idle' && (session.variables.length + session.variablesOmitted) > 0;
    const prompt = restart
      ? uiText("Restart the {0} clean? Its current values are cleared, and a fresh {1} session starts{2}.", name, languageName[session.language], request ? (" " + uiText("on Slurm (")) + slurmSummary(request) + ')' : '')
      : saves
        ? uiText("Stop the {0}? Serializable values within the checkpoint limit will be saved and restored next time.", name)
        : uiText("Stop the {0}{1}? The values defined in it are gone; the next {2} cell there starts a new session.", name, session.place ? ' on ' + session.place.label : '', languageName[session.language]);
    if (!window.confirm(prompt)) return;
    setAsking((restart ? 'restart:' : 'stop:') + session.sessionId); setAskProblem('');
    try {
      const stopped = await call(client, 'kernel.stop', { projectId, sessionId: session.sessionId, save: !restart });
      if (saves && stopped.session.problem) setAskProblem(stopped.session.problem);
      if (restart) {
        const started = await call(client, 'kernel.start', { projectId, language: session.language, place: session.place?.placeId ?? 'local', ...(session.notebook ? { notebook: session.notebook } : {}), restore: false });
        openSession(started.session);
      }
      void again();
    }
    catch (error) { setAskProblem(failure(error)); }
    finally { setAsking(''); }
  }
  async function saveCheckpoint(session: Session) {
    setAsking('save:' + session.sessionId); setAskProblem('');
    try { await call(client, 'kernel.checkpoint', { projectId, language: session.language, ...(session.notebook ? { notebook: session.notebook } : {}), changeId: 'ui-ckpt-' + crypto.randomUUID() }); void again(); }
    catch (error) { setAskProblem(failure(error)); }
    finally { setAsking(''); }
  }
  async function fork(language: Language, book: string | null, fromCheckpointId?: string) {
    const forkTo = 'nb-' + crypto.randomUUID().slice(0, 12);
    setAsking('fork:' + language + ':' + book); setAskProblem('');
    try {
      const { checkpoint } = await call(client, 'kernel.checkpoint', { projectId, language, forkTo,
        ...(book ? { notebook: book } : {}), ...(fromCheckpointId ? { fromCheckpointId } : {}), changeId: 'ui-' + forkTo });
      if (!checkpoint) throw new Error(uiText("No checkpoint was saved."));
      if (checkpoint.skipped.length) setAskProblem((uiText("Fork skipped") + " ") + checkpoint.skipped.map(v => v.name).join(', '));
      showNotebook(forkTo); onFork?.(forkTo); void again();
    } catch (error) { setAskProblem(failure(error)); }
    finally { setAsking(''); }
  }
  async function start(language: Language, book: string | null, restore?: boolean, placeOverride?: string) {
    const key = `${book ?? ''}:${language}`;
    const tag = (restore === false ? 'clean:' : restore === true ? 'restore:' : 'start:') + language + ':' + (book ?? '');
    const targetId = placeOverride ?? places?.use[language] ?? 'local';
    const targetLabel = targetId === 'local' ? uiText("This machine") : places?.places.find(p => p.placeId === targetId)?.label ?? targetId;
    setAsking(tag); setAskProblem('');
    setStartFailures(prev => { if (!(key in prev)) return prev; const next = { ...prev }; delete next[key]; return next; });
    try {
      const { session } = await call(client, 'kernel.start', { projectId, language, ...(book ? { notebook: book } : {}), ...(placeOverride ? { place: placeOverride } : {}), ...(restore !== undefined ? { restore } : {}) });
      openSession(session);
      void again();
    }
    catch (error) {
      const msg = failure(error);
      setAskProblem(msg);
      if (targetId !== 'local') {
        setStartFailures(prev => ({ ...prev, [key]: { placeId: targetId, label: targetLabel, message: msg } }));
      }
    }
    finally { setAsking(''); }
  }
  async function discardCheckpoint(language: Language, book: string | null) {
    const name = uiText("{0} checkpoint", languageName[language]) + of(book);
    if (!window.confirm(uiText("Discard the saved {0}? Its saved values on disk will be removed.", name))) return;
    setAsking('discard:' + language + ':' + (book ?? '')); setAskProblem('');
    try { await call(client, 'kernel.checkpoint', { projectId, language, ...(book ? { notebook: book } : {}), place: checkpoints.get(book)?.[language]?.place?.placeId ?? 'local', discard: true }); void again(); }
    catch (error) { setAskProblem(failure(error)); }
    finally { setAsking(''); }
  }
  // The newest of a notebook's language that ended says so in its own place; the ones before it are listed.
  const ended = read.sessions.filter(s => s.state === 'ended' && latest.get(s.notebook ?? null)?.[s.language] !== s).sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt));
  const by = (principal: string) => { const name = who(principal).name; return name === 'You' ? 'you' : name; };
  const startButton = (language: Language, book: string | null, words: string, restore?: boolean, primary = false) => {
    const tag = (restore === false ? 'clean:' : restore === true ? 'restore:' : 'start:') + language + ':' + (book ?? '');
    return <button key={words} className={primary ? 'primary' : 'secondary'} disabled={!!asking} title={restore === true ? uiText("Start the {0} session{1} and load its saved checkpoint", languageName[language], of(book)) : restore === false ? uiText("Start a fresh {0} session{1} without loading saved values", languageName[language], of(book)) : uiText("Start the {0} session{1} now, without running a cell", languageName[language], of(book))} onClick={() => void start(language, book, restore)}>{asking === tag ? (restore === true ? uiText("Restoring…") : uiText("Starting…")) : words}</button>;
  };
  const card = (language: Language, book: string | null) => {
    const session = latest.get(book)?.[language], active = live(session);
    const target = places?.places.find(p => p.placeId === (active ? active.place?.placeId : places.use[language]));
    const blocked = active?.place && !active.place.slurm && (target?.slurm || target?.check?.hasSlurm);
    const ckpt = active ? read.checkpoints.find(c => c.language === language && (c.notebook ?? null) === book &&
      (c.place?.placeId ?? 'local') === (active.place?.placeId ?? 'local')) : checkpoints.get(book)?.[language];
    const timing = active?.slurmTime;
    const mine = active ? cells.filter(c => c.sessionId === active.sessionId) : [];
    const running = mine.find(c => c.state === 'running'), waiting = mine.filter(c => c.state === 'queued').length;
    const held = active ? active.variables.reduce((sum, v) => sum + v.bytes, 0) : 0;
    const canSave = !!active && active.state === 'idle' && (active.variables.length + active.variablesOmitted) > 0;
    // Where the next session of the language starts, when the project names a server.
    const where = places?.places.length ? <span className="nb-proc-where"><PlaceChip client={client} projectId={projectId} language={language} session={session} places={places} onChanged={setPlaces} /></span> : null;
    const savedTotal = ckpt ? ckpt.variables.length + ckpt.variablesOmitted : 0;
    const sample = active ? samples[active.sessionId] : undefined;
    const isCollapsed = active ? !!collapsed[active.sessionId] : false;
    const rssMiB = sample?.rssBytes !== undefined ? sample.rssBytes / 1048576 : undefined;
    const memCapMiB = active?.place?.slurm?.memoryMiB ?? parseMetricCount(sample?.nodeMemTotal) ?? undefined;
    const rowMemLabel = rssMiB !== undefined ? formatMiB(rssMiB) : held > 0 ? bytesText(held) : active ? uiText("{0} val", active.variables.length + active.variablesOmitted) : '';
    const rowMemUnit = rssMiB !== undefined ? 'RSS' : held > 0 ? uiText("held") : uiText("values");
    const rowMemPct = rssMiB !== undefined && memCapMiB ? clampPct(rssMiB / memCapMiB) : rssMiB ? Math.min(100, Math.max(10, Math.log2(rssMiB + 1) * 7)) : held > 0 ? Math.min(100, Math.max(8, Math.log2(held / 1024 + 1) * 5)) : 0;
    const rowCpuLabel = sample?.cpuPercent !== undefined ? uiText("{0} cores", (sample.cpuPercent / 100).toFixed(1)) : active ? `${active.cells} ${active.cells === 1 ? uiText("cell") : uiText("cells")}` : '';
    const rowCpuUnit = sample?.cpuPercent !== undefined ? 'CPU' : active?.state === 'busy' ? uiText("running") : uiText("run");
    const rowCpuPct = sample?.cpuPercent !== undefined ? clampPct((sample.cpuPercent / 100) / Math.max(1, active?.place?.slurm?.cpus ?? 1)) : active?.state === 'busy' ? 65 : 0;
    const runningLines = running ? running.code.replace(/\s+$/, '').split('\n').slice(0, 4) : [];
    const runningMs = running ? Math.max(0, Math.max(now, Date.now()) - Date.parse(running.startedAt ?? running.queuedAt)) : 0;

    return <section key={language} className={'nb-proc ' + (active?.state ?? (ckpt ? 'saved' : 'off'))} aria-label={languageName[language] + (" " + uiText("session")) + of(book)}>
      <header className="nb-proc-head">
        {active && (
          <button
            type="button"
            className="nb-proc-toggle"
            aria-expanded={!isCollapsed}
            aria-label={(isCollapsed ? uiText("Expand ") : uiText("Collapse ")) + uiText("{0} session", languageName[language])}
            onClick={() => setCollapsed(prev => ({ ...prev, [active.sessionId]: !prev[active.sessionId] }))}
          >
            <Icon name="chevron" size={12} />
          </button>
        )}
        <span className={'nb-lang ' + language}>{languageName[language]}</span>
        <div className="nb-proc-title-block">
          <div className="nb-proc-title-row">
            <h3>{active?.version ? active.version.replace(/^(?:R version|Python)\s+/i, '') : uiText("Session")}</h3>
            <span className="nb-proc-state"><span className="nb-dot" aria-hidden="true" />{active ? uiText(stateWords[active.state]) : ckpt ? uiText("Saved checkpoint") : uiText("Not running")}</span>
            {active?.place && <span className="nb-proc-host-tag">{active.place.label}{active.host ? ` · ${active.host}` : ''}</span>}
            {active && !active.place && <span className="nb-proc-host-tag">{uiText("This machine")}</span>}
            {!active && where}
            {running && <span className="nb-proc-elapsed">{clockElapsed(runningMs)}</span>}
          </div>
          {!active && (
            <p className="nb-proc-sub">
              {ckpt ? (
                <>{uiText("Saved")} {clock(Date.parse(ckpt.createdAt))} · <strong>{savedTotal} {savedTotal === 1 ? uiText("value") : uiText("values")}</strong>{ckpt.bytes ? ` (${bytesText(ckpt.bytes)})` : ''}{ckpt.skipped.length ? uiText(" · {0} not saved", ckpt.skipped.length) : ''}</>
              ) : (
                <>
                  {session ? uiText("Ended {0} · {1}", clock(Date.parse(session.endedAt!)), endedHow(session, who).split('.')[0]) : uiText("Starts on next cell")}
                  {target?.slurm ? <> · <span className="nb-proc-slurm-inline">Slurm {slurmSummary(target.slurm)}</span></> : null}
                </>
              )}
            </p>
          )}
        </div>
        {active && (
          <div className="nb-micro-meters" aria-label={uiText("Session telemetry")}>
            <div className="nb-micro-meter">
              <div className="nb-micro-meter-label"><strong>{rowMemLabel}</strong><span>{rowMemUnit}</span></div>
              <span className="nb-meter-track" aria-hidden="true"><span className="nb-meter-fill mem" style={{ width: `${rowMemPct}%` }} /></span>
            </div>
            <div className="nb-micro-meter">
              <div className="nb-micro-meter-label"><strong>{rowCpuLabel}</strong><span>{rowCpuUnit}</span></div>
              <span className="nb-meter-track" aria-hidden="true"><span className="nb-meter-fill cpu" style={{ width: `${rowCpuPct}%` }} /></span>
            </div>
          </div>
        )}
        <span className="nb-proc-actions">
          {active && onOpenSession && <button className="text-button" title={(uiText("Open the") + " ") + languageName[language] + (" " + uiText("session in") + " ") + named(book)} onClick={() => openSession(active)}>{uiText("Open notebook")}</button>}
          {running && <button className="secondary" disabled={asking === 'interrupt:' + running.cellId} onClick={() => void interrupt(running)}>{uiText("Interrupt")}</button>}
          {canSave && <button className="text-button" disabled={!!asking} title={uiText("Save a checkpoint of this session's serializable values")} onClick={() => void saveCheckpoint(active!)}>{asking === 'save:' + active!.sessionId ? uiText("Saving…") : uiText("Save")}</button>}
          {active && <button className="text-button" disabled={!!asking} title={uiText("End the {0} session and start a clean one", languageName[language])} onClick={() => void stop(active, true)}>{asking === 'restart:' + active.sessionId ? uiText("Restarting…") : blocked && target?.slurm ? uiText("Restart on Slurm") : uiText("Restart")}</button>}
          {onFork && (canSave || (!active && ckpt)) && <button className="text-button" disabled={!!asking} title={uiText("Copy saved values into a new notebook at the same place. Cell history stays here.")} onClick={() => void fork(language, book, active ? undefined : ckpt?.checkpointId)}>{asking === 'fork:' + language + ':' + book ? uiText("Forking…") : uiText("Fork")}</button>}
          {active && <button className="text-button nb-proc-stop" disabled={!!asking} title={canSave ? uiText("Stop the {0} session and keep a checkpoint of its values", languageName[language]) : uiText("End the {0} session", languageName[language])} onClick={() => void stop(active)}><Icon name="stop" size={12} /><span>{asking === 'stop:' + active.sessionId ? uiText("Stopping…") : uiText("Stop")}</span></button>}
          {!active && ckpt && <>
            {startButton(language, book, uiText("Restore"), true, true)}
            {startButton(language, book, uiText("Start clean"), false)}
            <button className="text-button nb-proc-stop" disabled={!!asking} title={uiText("Delete the saved checkpoint from disk")} onClick={() => void discardCheckpoint(language, book)}>{uiText("Discard")}</button>
          </>}
          {!active && !ckpt && startButton(language, book, uiText("Start"))}
        </span>
      </header>
      {!active && session?.ending === 'not-started' && session.problem && !places && <p className="nb-login-block" role="alert">{session.problem}</p>}
      {!active && places && (() => {
        const key = `${book ?? ''}:${language}`;
        const failed = startFailures[key]
          ?? (session?.ending === 'not-started' && session.place
            ? { placeId: session.place.placeId, label: session.place.label, message: session.problem || uiText("The session could not start on {0}.", session.place.label) }
            : session?.ending === 'disconnected' && session.place
              ? { placeId: session.place.placeId, label: session.place.label, message: uiText("The connection to {0} was lost.", session.place.label) }
              : null);
        if (!failed) {
          return session?.ending === 'not-started' && session.problem
            ? <p className="nb-login-block" role="alert">{session.problem}</p>
            : null;
        }
        return (
          <HostRecoveryBar
            client={client}
            projectId={projectId}
            places={places}
            onPlaces={setPlaces}
            failedPlaceId={failed.placeId}
            failedLabel={failed.label}
            errorMessage={failed.message}
            language={language}
            retrying={!!asking}
            onRetry={() => void start(language, book, undefined, failed.placeId)}
            onAfterSwitch={nextPlaceId => void start(language, book, undefined, nextPlaceId)}
          />
        );
      })()}
      {blocked && <p className="nb-login-block" role="status">{uiText("Login host · New cells blocked.")} {target?.slurm ? canSave ? uiText("Stop to save eligible values, or restart clean on Slurm.") : uiText("Restart on Slurm to run code on a compute node.") : uiText("Choose a partition in Servers → Edit, then restart.")}</p>}
      {active && running && (
        <div className="nb-proc-running-card">
          <div className="nb-proc-running-head">
            <span className="pulse-dot" aria-hidden="true" />
            <span className="nb-proc-running-label">{uiText("RUNNING CELL")} {clockElapsed(runningMs)}</span>
            {onCell ? <button className="text-button" title={uiText("Show the cell in its notebook")} onClick={() => { showNotebook(book); onCell(running.cellId, book); }}>{languageName[language]} {running.number}</button> : <span>{languageName[language]} {running.number}</span>}
            {running.purpose && <span className="nb-proc-running-purpose">{running.purpose}</span>}
            <small>{by(running.by)}</small>
          </div>
          {runningLines.length > 0 && (
            <ol className="nb-proc-code-preview">
              {runningLines.map((line, i) => <li key={i}><span>{i + 1}</span><code>{line || ' '}</code></li>)}
            </ol>
          )}
        </div>
      )}
      {active && !isCollapsed && <div className="nb-proc-body">
        <dl className="nb-proc-facts">
          <div><dt>{uiText("Runs")}</dt><dd>{active.place ? <>{uiText("on")} {active.place.label} <small>{uiText("in")} {active.place.folder}</small></> : <>{uiText("on this machine")}{active.host ? <small> {active.host}</small> : null}</>}{where}</dd></div>
          {active.place && <div><dt>{uiText("Run host")}</dt><dd><strong>{active.host || uiText("Not reported yet")}</strong> <small>{uiText("via")} {active.loginHost ?? active.place.destination}</small></dd></div>}
          {active.place?.slurm && <div><dt>Slurm</dt><dd>{active.jobId ? (uiText("Job") + " ") + active.jobId : uiText("Requesting allocation…")} <small>· {slurmSummary(active.place.slurm)}</small></dd></div>}
          {timing && <>
            <SlurmRemaining end={Date.parse(timing.endAt)} estimated={timing.source === 'request'} />
            <div><dt>{uiText("Auto-save")}</dt><dd>
              {timing.status === 'scheduled' && <>{uiText("At")} {clock(Date.parse(timing.saveAt), true)} {uiText("when idle")}</>}
              {timing.status === 'waiting' && (running || waiting ? uiText("Waiting for cells to finish") : uiText("Waiting for an idle session"))}
              {timing.status === 'saving' && uiText("Saving checkpoint…")}
              {timing.status === 'saved' && (ckpt?.autoRestore
                ? <>{uiText("Saved")} {savedTotal} {savedTotal === 1 ? uiText("value") : uiText("values")} {uiText("at")} {clock(Date.parse(ckpt.createdAt), true)}{ckpt.skipped.length ? <span className="nb-no-job"> · {ckpt.skipped.length} {uiText("skipped")}</span> : null}<small> {uiText("· Restores on next start")}</small></>
                : uiText("No active checkpoint"))}
              {timing.status === 'empty' && uiText("No values to save")}
              {timing.status === 'failed' && <span className="nb-no-job">{uiText("Save failed. Try Save while idle.")}</span>}
              {timing.status === 'missed' && <span className="nb-no-job">{uiText("Time limit reached. Check the last checkpoint.")}</span>}
            </dd></div>
          </>}
          {active.program && <div><dt>{uiText("Program")}</dt><dd><code>{active.program}</code>{environmentOf(active) && <small> · {environmentOf(active)}</small>}</dd></div>}
          <div><dt>{uiText("Process")}</dt><dd>{active.pid ? <code>{active.pid}</code> : uiText("not reported yet")} <small>· {active.cells} {active.cells === 1 ? uiText("cell") : uiText("cells")}{waiting ? uiText(", {0} waiting", waiting) : ''} · {active.variables.length + active.variablesOmitted} {active.variables.length + active.variablesOmitted === 1 ? uiText("value") : uiText("values")}{held ? ` (${bytesText(held)})` : ''}</small></dd></div>
          <div><dt>{uiText("Last heartbeat")}</dt><dd title={(active.lastHeartbeatAt ?? sample?.at ?? active.variablesAt ?? active.startedAt) ? when(active.lastHeartbeatAt ?? sample?.at ?? active.variablesAt ?? active.startedAt).full : undefined}>
            {formatHeartbeatAge(active.lastHeartbeatAt ?? sample?.at ?? active.variablesAt ?? active.startedAt, now)}
          </dd></div>
          <div><dt>{uiText("Started")}</dt><dd title={when(active.startedAt).full}>{(() => {
            const startedMs = Date.parse(active.startedAt);
            const elapsed = Math.max(now, Date.now()) - startedMs;
            if (elapsed >= 86_400_000) {
              const stamp = when(active.startedAt);
              return <>{uiText("by")} {by(active.startedBy)} {uiText("on")} {stamp.text} <small>· {durationText(elapsed)} {uiText("ago")}</small></>;
            }
            return <>{uiText("by")} {by(active.startedBy)} {uiText("at")} {clock(startedMs)} <small>· {durationText(elapsed)} {uiText("ago")}</small></>;
          })()}</dd></div>
          {active.restoredFrom && <div><dt>{uiText("Restored")}</dt><dd>{active.restoredFrom.count} {active.restoredFrom.count === 1 ? uiText("value") : uiText("values")} {uiText("after cell")} {active.restoredFrom.afterCellNumber}{active.restoredFrom.skippedCount ? <small> · {active.restoredFrom.skippedCount} {uiText("skipped")}</small> : null}</dd></div>}
        </dl>
        {canSample && active.place && active.host && active.pid && (
          <SessionResources
            key={active.sessionId}
            client={client}
            projectId={projectId}
            sessionId={active.sessionId}
            hasClock={!!timing}
            slurmCpus={active.place.slurm?.cpus}
            slurmMemoryMiB={active.place.slurm?.memoryMiB}
            onSample={s => onSample(active.sessionId, s)}
          />
        )}
        {active.problem && <p className="nb-note">{active.problem}</p>}
      </div>}
    </section>;
  };
  return <div className="nb-pane nb-procs" data-rho-view-state="ready">
    <section className="nb-compute-hero" aria-label={uiText("Compute summary")}>
      <div className="nb-hero-metric">
        <div className="nb-hero-line"><strong>{heroMemValue}</strong><span>{heroMemSub}</span></div>
        <span className="nb-meter-track hero" aria-hidden="true"><span className="nb-meter-fill mem" style={{ width: `${heroMemPct}%` }} /></span>
      </div>
      <div className="nb-hero-metric">
        <div className="nb-hero-line"><strong>{heroCpuValue}</strong><span>{heroCpuSub}</span></div>
        <span className="nb-meter-track hero" aria-hidden="true"><span className="nb-meter-fill cpu" style={{ width: `${heroCpuPct}%` }} /></span>
      </div>
      <div className="nb-hero-count">
        <strong>{allLive.length}</strong>
        <span>{allLive.length === 1 ? uiText("kernel") : uiText("kernels")} · {runningCount} {uiText("running")}</span>
      </div>
    </section>
    {problem && <p className="inline-error" role="alert">{problem}</p>}
    {askProblem && <p className="inline-error" role="alert">{askProblem}</p>}
    {books.map(book => {
      const bookLive = languages.map(l => live(latest.get(book)?.[l])).filter((s): s is Session => !!s);
      const any = bookLive.length > 0 || languages.some(l => !!checkpoints.get(book)?.[l]);
      const bookRss = bookLive.reduce((sum, s) => sum + (samples[s.sessionId]?.rssBytes ?? 0), 0);
      const bookCpu = bookLive.reduce((sum, s) => sum + (samples[s.sessionId]?.cpuPercent ?? 0), 0);
      // A notebook of the person's with nothing running and nothing saved says so in one line.
      if (several && book !== null && !any) return <section key={book} className="nb-proc-book quiet" aria-label={named(book)}>
        <div className="nb-proc-book-head">
          <h2 className="nb-proc-book-name">{named(book)}</h2>
          <span className="nb-proc-book-summary">{uiText("idle")}</span>
        </div>
        <p className="nb-proc-off">{uiText("No session running; its first cell of each language starts one.")} {languages.map(l => startButton(l, book, (uiText("Start") + " ") + languageName[l]))}</p>
      </section>;
      return <section key={book ?? ''} className={'nb-proc-book' + (several && book === shownNotebook ? ' shown' : '')} aria-label={several ? named(book) : undefined}>
        {several && <div className="nb-proc-book-head">
          <h2 className="nb-proc-book-name">
            {named(book)}
            {book === shownNotebook && <span className="nb-proc-current-badge">{uiText("CURRENT")}</span>}
            {book === null && <small> {uiText("· default Agent notebook")}</small>}
          </h2>
          <span className="nb-proc-book-summary">
            {bookLive.length > 0
              ? `${bookLive.length} ${bookLive.length === 1 ? uiText("kernel") : uiText("kernels")}${bookRss > 0 ? ` · ${formatMiB(bookRss / 1048576)}` : ''}${bookCpu > 0 ? uiText(" · {0} cores", (bookCpu / 100).toFixed(1)) : ''}`
              : uiText("0 active")}
          </span>
        </div>}
        {languages.map(language => card(language, book))}
      </section>;
    })}
    {ended.length > 0 && <details className="nb-proc-ended">
      <summary>{ended.length} {ended.length === 1 ? uiText("session") : uiText("sessions")} {uiText("ended")}</summary>
      <ul>{ended.slice(0, sessionsPaneLimits.ended).map(s => <li key={s.sessionId}>
        <span className={'nb-lang ' + s.language}>{languageName[s.language]}</span>
        <span className="nb-proc-ended-what"><strong>{s.version ? s.version.replace(/^R version (\S+).*$/, 'R $1') : languageName[s.language]}</strong>{of(s.notebook ?? null)}{s.place ? (" " + uiText("on") + " ") + s.place.label + (s.host ? ' · ' + s.host : '') : ''} · {s.cells} {s.cells === 1 ? uiText("cell") : uiText("cells")}
          <small>{clock(Date.parse(s.startedAt))}–{s.endedAt ? clock(Date.parse(s.endedAt)) : '?'} · {endedHow(s, who).split('.')[0]}</small></span>
      </li>)}</ul>
      {ended.length > sessionsPaneLimits.ended && <p className="nb-note">{uiText("The")} {sessionsPaneLimits.ended} {uiText("newest are listed.")}</p>}
    </details>}
  </div>;
}
