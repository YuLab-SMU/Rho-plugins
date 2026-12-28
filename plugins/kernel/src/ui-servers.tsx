import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { createContext, useContext, type ComponentType, type ReactNode, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from './ui-icons.js';
import { at, languageName, languages, latestSessions, useAuthors, useKernel, type Session } from './ui-kernel-read.js';
import { bytesText } from './ui-variables.js';
import { formatMiB } from './ui-session-resources.js';
import { versionOf, call, useShell, withShell, type KernelShell, type UiClient, type UiSnapshot, type KernelOutputs } from './ui-base.js';

// Where the live sessions run: this machine, or a folder on one of the person's servers, reached
// through Hoploom when Hoploom manages it and with ssh otherwise. Each place says what a
// connection to it last saw (its system, its folder, R and Python there), which sessions run there
// now, and where each language's next session starts. A server Hoploom manages shows the skills
// bound to it, which say how that server is used and can be read here, as the Agent reads them. A
// place's files are listed as the server has them, and a file is copied into the project to be
// looked at in its own viewer; a copy says when the file on the server has changed since.
type Places = KernelOutputs['kernel.places'];
type Servers = KernelOutputs['kernel.servers'];
type Skill = Servers['servers'][number]['skills'][number];
type Place = Places['places'][number];
type Check = NonNullable<Place['check']>;
export function slurmSummary(r: NonNullable<Place['slurm']>) {
  return [r.partition, r.cpus + (r.cpus === 1 ? ' CPU' : ' CPUs'), r.memoryMiB % 1024 ? r.memoryMiB + ' MiB' : r.memoryMiB / 1024 + ' GiB', r.minutes + ' min'].join(' · ');
}
type Listing = KernelOutputs['kernel.place.list'];
type Language = Session['language'];
const failure = (error: unknown) => error instanceof Error ? error.message : uiText("The server could not be reached.");
function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf('.');
  return dot <= 0 || name.length - dot > 8 ? <span>{name}</span>
    : <span className="sv-name"><span>{name.slice(0, dot)}</span>{name.slice(dot)}</span>;
}
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const day = (iso: string) => { const d = new Date(iso); return d.toDateString() === new Date().toDateString() ? at(iso) : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }); };

export type EnvironmentStatus = 'online' | 'offline' | 'unchecked';

export function placeHeartbeatAt(place: Place, liveSessions?: readonly Session[]): string | null {
  const candidates: string[] = [];
  if (place.lastHeartbeatAt) candidates.push(place.lastHeartbeatAt);
  if (place.check?.ok && place.check.at) candidates.push(place.check.at);
  for (const s of liveSessions ?? []) {
    if (s.state === 'ended' || s.place?.placeId !== place.placeId) continue;
    const stamp = s.lastHeartbeatAt ?? s.variablesAt ?? s.startedAt;
    if (stamp) candidates.push(stamp);
  }
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const iso of candidates) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > bestMs) { bestMs = ms; best = iso; }
  }
  return best;
}

export function placeStatus(place: Place, liveSessions?: readonly Session[], hoploomMissing = false): EnvironmentStatus {
  if (liveSessions?.some(s => s.state !== 'ended' && s.place?.placeId === place.placeId)) return 'online';
  if (hoploomMissing || (place.check && !place.check.ok)) return 'offline';
  if (place.check?.ok || place.lastHeartbeatAt) return 'online';
  return 'unchecked';
}

export function formatHeartbeatAge(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return uiText("No heartbeat yet");
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return uiText("No heartbeat yet");
  const diff = Math.max(0, nowMs - ms);
  if (diff < 45_000) return uiText("just now");
  if (diff < 3_600_000) return uiText("{0}m ago", Math.floor(diff / 60_000));
  if (diff < 86_400_000) return uiText("{0}h ago", Math.floor(diff / 3_600_000));
  return day(iso);
}

// Inline recovery banner shown whenever a host connection fails (Servers, Sessions, or Notebook),
// letting the person immediately re-select another host or fall back to this machine and retry.
export function HostRecoveryBar({
  client,
  projectId,
  places,
  onPlaces,
  failedPlaceId,
  failedLabel,
  errorMessage,
  language,
  onRetry,
  onAfterSwitch,
  onEditHost,
  onRemoveHost,
  retrying = false,
}: {
  client: UiClient;
  projectId: string;
  places: Places;
  onPlaces: (next: Places) => void;
  failedPlaceId: string;
  failedLabel: string;
  errorMessage?: string | null;
  language?: Language;
  onRetry?: () => void;
  onAfterSwitch?: (nextPlaceId: string) => void;
  onEditHost?: () => void;
  onRemoveHost?: () => void;
  retrying?: boolean;
}) {
  const alternatives = useMemo(() => {
    const list: Array<{ id: string; label: string; status: EnvironmentStatus }> = [];
    if (failedPlaceId !== 'local') list.push({ id: 'local', label: uiText("This machine"), status: 'online' });
    for (const p of places.places) {
      if (p.placeId === failedPlaceId) continue;
      list.push({ id: p.placeId, label: p.label, status: placeStatus(p) });
    }
    return list;
  }, [places, failedPlaceId]);
  const preferredDefault = alternatives.find(a => a.status === 'online')?.id ?? alternatives[0]?.id ?? 'local';
  const [picked, setPicked] = useState(preferredDefault);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState('');
  useEffect(() => {
    if (!alternatives.some(a => a.id === picked)) setPicked(preferredDefault);
  }, [alternatives, picked, preferredDefault]);

  async function applySwitch(targetId: string) {
    setSwitching(true);
    setSwitchError('');
    try {
      const use = language ? { [language]: targetId } : { r: targetId, python: targetId };
      const next = await call(client, 'kernel.place.set', { projectId, use });
      onPlaces(next);
      onAfterSwitch?.(targetId);
    } catch (error) {
      setSwitchError(failure(error));
    } finally {
      setSwitching(false);
    }
  }

  return (
    <div className="sv-recovery" role="alert">
      <div className="sv-recovery-head">
        <Icon name="offline" size={14} />
        <div className="sv-recovery-copy">
          <strong>{uiText("Connection to {0} failed", failedLabel)}</strong>
          {errorMessage && <span>{errorMessage}</span>}
        </div>
      </div>
      <div className="sv-recovery-actions">
        {alternatives.length > 0 && (
          <div className="sv-recovery-pick">
            <select
              aria-label={uiText("Choose fallback host")}
              value={picked}
              disabled={switching}
              onChange={e => setPicked(e.target.value)}
            >
              {alternatives.map(alt => (
                <option key={alt.id} value={alt.id}>
                  {alt.label}{alt.status === 'offline' ? ` (${uiText("Offline")})` : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="primary sv-recovery-btn"
              disabled={switching}
              onClick={() => void applySwitch(picked)}
            >
              {switching ? uiText("Switching…") : onAfterSwitch ? uiText("Switch & retry") : uiText("Switch host")}
            </button>
          </div>
        )}
        {failedPlaceId !== 'local' && picked !== 'local' && (
          <button type="button" className="secondary sv-recovery-btn" disabled={switching} onClick={() => void applySwitch('local')}>
            <Icon name="monitor" size={12} />
            <span>{uiText("Use This machine")}</span>
          </button>
        )}
        {onRetry && (
          <button type="button" className="secondary sv-recovery-btn" disabled={retrying || switching} onClick={onRetry}>
            <Icon name="refresh" size={12} />
            <span>{retrying ? uiText("Checking…") : uiText("Retry")}</span>
          </button>
        )}
        {onEditHost && (
          <button type="button" className="text-button sv-recovery-link" onClick={onEditHost}>{uiText("Edit host")}</button>
        )}
        {onRemoveHost && (
          <button type="button" className="text-button sv-recovery-link danger" onClick={onRemoveHost}>{uiText("Remove environment")}</button>
        )}
      </div>
      {switchError && <p className="inline-error">{switchError}</p>}
    </div>
  );
}

// The project's places, read again whenever the sessions change.
export function usePlaces(client: UiClient, projectId: string, cursor: number) {
  const [places, setPlaces] = useState<Places | null>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let active = true;
    call(client, 'kernel.places', { projectId }).then(value => {
      if (active) { setPlaces(value); setProblem(''); }
    }, error => { if (active) setProblem(failure(error)); });
    return () => { active = false; };
  }, [client, projectId, cursor]);
  return { places, problem, setPlaces };
}
// The servers Hoploom manages and their skills, read when the view opens and when asked.
function useServers(client: UiClient, projectId: string) {
  const [servers, setServers] = useState<Servers | null>(null);
  const again = () => {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(5000)
      : undefined;
    return call(client, 'kernel.servers', { projectId }, signal).then(setServers, error => {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      setServers({
        tool: {
          program: 'hoploom',
          ok: false,
          problem: timedOut ? uiText("Timed out reading saved hosts. Refresh or add an SSH server.") : failure(error),
        },
        servers: [],
        readAt: new Date().toISOString(),
      });
    });
  };
  useEffect(() => { void again(); }, [client, projectId]);
  return { servers, again };
}
const legacyCli = (servers: Servers | null) => /(?:^|[\\/])serverctl(?:\.exe)?$/i.test(servers?.tool.program ?? '');
// Hoploom's problem, unless it is simply not installed here.
const toolProblem = (servers: Servers | null) => servers && !servers.tool.ok && !/ was not found\.$/.test(servers.tool.problem ?? '') ? servers.tool.problem : null;

// Where a session runs, as a phrase: "on Lab server", or nothing for this machine.
export const whereOf = (session: Pick<Session, 'place'> | undefined) => session?.place ? 'on ' + session.place.label : '';

// A file named in a session on a server is shown in the Servers view, in its folder there.
let asked: { placeId: string; path: string; at: number } | null = null;
const listeners = new Set<() => void>();
export function showOnServer(placeId: string, path: string) { asked = { placeId, path, at: Date.now() }; for (const listener of listeners) listener(); }
const useAsked = () => useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => asked);

// The shell mounts the chooser outside clipped window headers, even when
// the Notebook itself has portaled its controls into another view.
export const PlacePopover = createContext<ComponentType<{
  anchor: HTMLElement | null; open: boolean; label: string; className: string; autoFocusFirst: boolean;
  onClose: (refocus: boolean) => void; children: ReactNode;
}> | null>(null);
export const PlacePopoverProvider = PlacePopover.Provider;

// Which place a language's next cell runs in, beside the language chip: the live session's place,
// else the one the project chose. Choosing another changes where the next session starts; a live
// session stays where it is until it is stopped.
export function PlaceChip({ client, projectId, language, session, places, onChanged }: { client: UiClient; projectId: string; language: Language; session: Session | undefined; places: Places | null; onChanged: (places: Places) => void }) {
  const [problem, setProblem] = useState('');
  const Popover = useContext(PlacePopover);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!places || !places.places.length) return null;
  const live = session && session.state !== 'ended' ? session : undefined, chosen = places.use[language];
  const label = (id: string) => id === 'local' ? uiText("This machine") : places.places.find(p => p.placeId === id)?.label ?? id;
  const target = places.places.find(p => p.placeId === (live ? live.place?.placeId : chosen));
  const targetStatus: EnvironmentStatus = target ? placeStatus(target, live ? [live] : []) : 'online';
  const dotClass = targetStatus === 'online' ? 'passed' : targetStatus === 'offline' ? 'problem' : 'idle';
  const route = live?.place?.slurm ? live.host ?? 'Slurm' : target?.slurm ? (live ? uiText("Blocked") : 'Slurm') : '';
  const shown = (live ? (live.place ? live.place.label : uiText("This machine")) : label(chosen)) + (route ? ' · ' + route : '');
  const title = (uiText("Where") + " ") + languageName[language] + ' runs';
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus({ preventScroll: true });
  };
  const choose = (id: string) => {
    setProblem('');
    void call(client, 'kernel.place.set', { projectId, use: { [language]: id } }).then(onChanged, error => {
      setProblem(failure(error));
      if (Popover) setOpen(true);
    });
  };
  const trigger = <><span className={'sv-status-dot ' + dotClass} aria-hidden="true" /><Icon name={(live ? live.place : chosen !== 'local') ? 'server' : 'monitor'} size={11} stroke={2} /><span>{shown}</span><Icon name="updown" size={10} stroke={2.2} /></>;
  const options = <>
    {['local', ...places.places.map(p => p.placeId)].map(id => {
      const p = id === 'local' ? null : places.places.find(x => x.placeId === id) ?? null;
      const st: EnvironmentStatus = p ? placeStatus(p, live ? [live] : []) : 'online';
      const hb = p ? placeHeartbeatAt(p, live ? [live] : []) : null;
      const meta = !p
        ? uiText("Online · Local")
        : st === 'online'
          ? uiText("Online · {0}", formatHeartbeatAge(hb))
          : st === 'offline'
            ? (hb ? uiText("Offline · {0}", formatHeartbeatAge(hb)) : uiText("Offline"))
            : uiText("Not checked");
      return <button key={id} type="button" aria-pressed={chosen === id} onClick={event => {
        if (Popover) close(true);
        else event.currentTarget.closest('details')?.removeAttribute('open');
        choose(id);
      }}>
        <span className={'sv-status-dot ' + (st === 'online' ? 'passed' : st === 'offline' ? 'problem' : 'idle')} aria-hidden="true" />
        <Icon name={id === 'local' ? 'monitor' : 'server'} size={14} />
        <span className="sv-chip-opt-copy"><strong>{label(id)}</strong><small>{meta}</small></span>
        {chosen === id && <Icon name="check" size={13} />}
      </button>;
    })}
    {target?.slurm && <p>{uiText("New sessions ·")} {slurmSummary(target.slurm)}</p>}
    {live && (live.place?.placeId ?? 'local') !== chosen && <p>{uiText("The live")} {languageName[language]} {uiText("session stays")} {live.place ? (uiText("on") + " ") + live.place.label : uiText("on this machine")} {uiText("until it is stopped. The next one starts on")} {label(chosen)}.</p>}
    {problem && <p className="inline-error">{problem}</p>}
  </>;
  if (!Popover) return <details className="sv-chip">
    <summary title={title}>{trigger}</summary>
    <div className="sv-chip-menu" role="group" aria-label={title}>{options}</div>
  </details>;
  return <span className="sv-chip">
    <button type="button" ref={button} title={title} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>{trigger}</button>
    <Popover open={open} anchor={button.current} label={title} className="sv-chip-menu" autoFocusFirst onClose={close}>{options}</Popover>
  </span>;
}

export type TerminalLaunchTarget =
  | { kind: 'local' }
  | { kind: 'place'; placeId: string; label: string; host: string; via: 'hoploom' | 'serverctl' | 'ssh'; folder?: string }
  | { kind: 'host'; host: string; label?: string; via: 'hoploom' | 'serverctl' | 'ssh' };

// The page that shows it may give it the application's Markdown for a skill's text.
export function ServersPane({ shell, ...props }: Parameters<typeof ServersBody>[0] & { shell?: KernelShell }) { return withShell(shell, <ServersBody {...props} />); }
function ServersBody({ client, snapshot, onPath, onBrowse, onOpenTerminal }: { onBrowse?: (placeId: string) => void; onOpenTerminal?: (target: TerminalLaunchTarget) => void; client: UiClient; snapshot: UiSnapshot; onPath?: (path: string) => void }) {
  const projectId = snapshot.project.id;
  const { places, problem, setPlaces } = usePlaces(client, projectId, (snapshot.kernelCursor ?? snapshot.cursor));
  const { read } = useKernel(client, projectId, (snapshot.kernelCursor ?? snapshot.cursor));
  // The newest session of each language of each notebook.
  const latest = useMemo(() => [...new Set((read?.sessions ?? []).map(s => s.notebook ?? null))].flatMap(book => Object.values(latestSessions(read, book))), [read]);
  const who = useAuthors(snapshot);
  const [form, setForm] = useState<Place | 'new' | { presetServer: string } | null>(null);
  const [checking, setChecking] = useState<string[]>([]);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [browsing, setBrowsing] = useState<{ placeId: string; path: string; focus?: string } | null>(null);
  const [reading, setReading] = useState<{ server: string; name: string } | null>(null);
  const [collapsedPlaces, setCollapsedPlaces] = useState<Record<string, boolean>>({});
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [confirmRemoveStale, setConfirmRemoveStale] = useState(false);
  const [removing, setRemoving] = useState<string[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNowMs(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  const { servers, again: readServers } = useServers(client, projectId);
  const request = useAsked();
  useEffect(() => { if (!onBrowse && request) setBrowsing({ placeId: request.placeId, path: request.path.replace(/\/?[^/]*$/, ''), focus: request.path.split('/').at(-1) }); }, [request?.at, !!onBrowse]);
  const id = useId();
  if (!places) return <div className="nb-pane"><p className="nb-empty-line">{problem || uiText("Reading where the sessions run…")}</p></div>;

  const name = (by: string) => { const n = who(by).name; return n === 'You' ? 'you' : n.replace(/^An /, 'an '); };
  const sessionsOn = (placeId: string) => latest.filter((s): s is Session => !!s && (s.place?.placeId ?? 'local') === placeId);
  const checkpointsOn = (placeId: string) => (read?.checkpoints ?? []).filter(c => (c.place?.placeId ?? 'local') === placeId);
  const allLive = latest.filter((s): s is Session => !!s && s.state !== 'ended');
  const runningLive = allLive.filter(s => s.state === 'busy' || s.state === 'starting');
  const slurmPlaces = places.places.filter(p => !!p.slurm);
  const slurmMemMiB = slurmPlaces.reduce((sum, p) => sum + (p.slurm?.memoryMiB ?? 0), 0);
  const slurmCpus = slurmPlaces.reduce((sum, p) => sum + (p.slurm?.cpus ?? 0), 0);
  const heldBytes = allLive.reduce((sum, s) => sum + s.variables.reduce((vSum, v) => vSum + v.bytes, 0), 0);
  const choose = (language: Language, placeId: string) => {
    setProblems(p => ({ ...p, defaults: '' }));
    void call(client, 'kernel.place.set', { projectId, use: { [language]: placeId } })
      .then(setPlaces, error => setProblems(p => ({ ...p, defaults: failure(error) })));
  };
  const setDefaultAll = (placeId: string) => {
    setProblems(p => ({ ...p, defaults: '' }));
    void call(client, 'kernel.place.set', { projectId, use: { r: placeId, python: placeId } })
      .then(setPlaces, error => setProblems(p => ({ ...p, defaults: failure(error) })));
  };
  async function check(place: Place) {
    setChecking(c => c.includes(place.placeId) ? c : [...c, place.placeId]);
    setProblems(p => ({ ...p, [place.placeId]: '' }));
    try {
      const { check: result } = await call(client, 'kernel.place.check', { projectId, placeId: place.placeId }, AbortSignal.timeout(65000));
      setPlaces(current => current && {
        ...current,
        places: current.places.map(p => p.placeId === place.placeId && p.at === place.at
          ? { ...p, check: result, lastHeartbeatAt: result.ok ? result.at : (p.lastHeartbeatAt ?? null) }
          : p),
      });
    }
    catch (error) { setProblems(p => ({ ...p, [place.placeId]: failure(error) })); }
    finally { setChecking(c => c.filter(x => x !== place.placeId)); }
  }
  async function checkMany(list: Place[]) {
    await Promise.all(list.map(p => check(p)));
  }
  async function remove(place: Place, preferForce = false) {
    const placeLive = sessionsOn(place.placeId).filter(s => s.state !== 'ended');
    const placeCkpts = checkpointsOn(place.placeId);
    const needsForce = preferForce || placeLive.length > 0 || placeCkpts.length > 0;
    setRemoving(r => r.includes(place.placeId) ? r : [...r, place.placeId]);
    setProblems(p => ({ ...p, [place.placeId]: '' }));
    try {
      setPlaces(await call(client, 'kernel.place.set', { projectId, remove: place.placeId, ...(needsForce ? { force: true } : {}) }));
      setConfirmRemoveId(cur => cur === place.placeId ? null : cur);
      if (browsing?.placeId === place.placeId) setBrowsing(null);
    } catch (error) {
      const kind = (error as { error?: { kind?: string } } | null)?.error?.kind;
      if (!needsForce && kind === 'conflict') {
        try {
          setPlaces(await call(client, 'kernel.place.set', { projectId, remove: place.placeId, force: true }));
          setConfirmRemoveId(cur => cur === place.placeId ? null : cur);
          if (browsing?.placeId === place.placeId) setBrowsing(null);
          return;
        } catch (forceError) {
          setProblems(p => ({ ...p, [place.placeId]: failure(forceError) }));
          return;
        }
      }
      setProblems(p => ({ ...p, [place.placeId]: failure(error) }));
    } finally {
      setRemoving(r => r.filter(x => x !== place.placeId));
    }
  }
  const registry = servers?.tool;
  const manager = legacyCli(servers) ? 'serverctl' : 'Hoploom';
  const isMissingHoploom = (place: Place) => place.via !== 'ssh' && !!servers?.tool.ok && !servers.servers.some(s => s.server === place.destination);
  const stalePlaces = places.places.filter(p => placeStatus(p, sessionsOn(p.placeId), isMissingHoploom(p)) === 'offline');
  const onlineRemoteCount = places.places.filter(p => placeStatus(p, sessionsOn(p.placeId), isMissingHoploom(p)) === 'online').length;
  const unregisteredHosts = (servers?.tool.ok ? servers.servers : []).filter(
    s => !places.places.some(p => p.via !== 'ssh' && p.destination.toLowerCase() === s.server.toLowerCase()),
  );
  async function removeUnavailable() {
    if (!stalePlaces.length) return;
    const ids = stalePlaces.map(p => p.placeId);
    setRemoving(r => [...new Set([...r, ...ids])]);
    let latestPlaces = places;
    try {
      for (const p of stalePlaces) {
        try {
          latestPlaces = await call(client, 'kernel.place.set', { projectId, remove: p.placeId, force: true });
          if (browsing?.placeId === p.placeId) setBrowsing(null);
        } catch (error) {
          setProblems(prev => ({ ...prev, [p.placeId]: failure(error) }));
        }
      }
      setPlaces(latestPlaces);
      setConfirmRemoveStale(false);
    } finally {
      setRemoving(r => r.filter(x => !ids.includes(x)));
    }
  }
  const showHero = places.places.length > 0 || allLive.length > 0;
  const heroMemValue = heldBytes > 0 ? bytesText(heldBytes) : slurmMemMiB > 0 ? formatMiB(slurmMemMiB) : uiText("{0} environments", places.places.length + 1);
  const heroMemSub = heldBytes > 0
    ? uiText("held across {0} live {1}", allLive.length, allLive.length === 1 ? uiText("kernel") : uiText("kernels"))
    : slurmMemMiB > 0
      ? uiText("Slurm RAM quota · {0}", slurmPlaces.map(p => p.slurm!.partition).join(', '))
      : uiText("{0} online · {1} offline", onlineRemoteCount + 1, stalePlaces.length);
  const heroCpuValue = slurmCpus > 0 ? `${slurmCpus} ${slurmCpus === 1 ? 'CPU' : 'CPUs'}` : uiText("{0} live", allLive.length);
  const heroCpuSub = slurmCpus > 0
    ? uiText("Slurm preset · {0} min limit", slurmPlaces[0]!.slurm!.minutes)
    : runningLive.length > 0
      ? uiText("{0} running right now", runningLive.length)
      : uiText("new sessions launch on demand");
  const heroMemPct = heldBytes > 0 ? Math.min(100, Math.max(10, Math.log2(heldBytes / 1024 + 1) * 5)) : slurmMemMiB > 0 ? 18 : 0;
  const heroCpuPct = runningLive.length > 0 ? Math.min(100, runningLive.length * 32) : slurmCpus > 0 ? 14 : 0;
  const localUsedBy = languages.filter(l => places.use[l] === 'local');
  const localIsDefaultAll = localUsedBy.length === languages.length;
  const localLive = sessionsOn('local').filter(s => s.state !== 'ended');
  const localHeartbeat = localLive
    .map(s => s.lastHeartbeatAt ?? s.variablesAt ?? s.startedAt)
    .sort()
    .at(-1) ?? null;

  return <div className="nb-pane sv-pane" aria-labelledby={id}>
    <header className="sv-topbar">
      <h2 id={id} className="sv-visually-hidden">{uiText("Execution environments")}</h2>
      <div className="sv-routing" aria-label={uiText("Default targets for new sessions")}>
        {languages.map(l => (
          <label key={l} className="sv-route-pill">
            <span className={'nb-lang ' + l}>{languageName[l]}</span>
            <Icon name={places.use[l] === 'local' ? 'monitor' : 'server'} size={12} stroke={1.8} />
            <select aria-label={languageName[l] + uiText(" for new sessions")} value={places.use[l]} onChange={event => choose(l, event.target.value)}>
              <option value="local">{uiText("This machine")}</option>
              {places.places.map(p => <option key={p.placeId} value={p.placeId}>{p.label}</option>)}
            </select>
          </label>
        ))}
      </div>
      <div className="sv-topbar-right">
        {places.places.length > 0 && (
          <button
            type="button"
            className="sv-action-btn"
            disabled={checking.length > 0}
            title={uiText("Check online status and heartbeat for all registered environments")}
            onClick={() => void checkMany(places.places)}
          >
            <Icon name="signal" size={12} />
            <span>{checking.length > 0 ? uiText("Checking…") : uiText("Check all")}</span>
          </button>
        )}
        <div className="sv-registry-chip" title={registry?.program}>
          <span className="sv-registry-name">{manager}{registry?.version && ' ' + registry.version}</span>
          <span className="sv-registry-count">{!servers ? uiText("Reading…") : registry?.ok ? `${servers.servers.length} ${servers.servers.length === 1 ? uiText("host") : uiText("hosts")}` : uiText("Unavailable")}</span>
          <button type="button" className="text-button" aria-label={uiText("Refresh saved hosts")} title={uiText("Refresh saved hosts")} onClick={() => void readServers()}><Icon name="refresh" size={12} /></button>
        </div>
        {!form && <button type="button" className="secondary sv-add-btn" onClick={() => setForm('new')}><Icon name="plus" size={13} stroke={2} />{uiText("Add a server")}</button>}
      </div>
    </header>
    {problems.defaults && <p className="inline-error" role="alert">{problems.defaults}</p>}

    {showHero && (
      <section className="nb-compute-hero sv-hero" aria-label={uiText("Remote compute overview")}>
        <div className="nb-hero-metric">
          <div className="nb-hero-line"><strong>{heroMemValue}</strong><span>{heroMemSub}</span></div>
          <span className="nb-meter-track hero" aria-hidden="true"><span className="nb-meter-fill mem" style={{ width: `${heroMemPct}%` }} /></span>
        </div>
        <div className="nb-hero-metric">
          <div className="nb-hero-line"><strong>{heroCpuValue}</strong><span>{heroCpuSub}</span></div>
          <span className="nb-meter-track hero" aria-hidden="true"><span className="nb-meter-fill cpu" style={{ width: `${heroCpuPct}%` }} /></span>
        </div>
        <div className="nb-hero-count">
          <strong>{places.places.length + 1}</strong>
          <span>{onlineRemoteCount + 1} {uiText("online")} · {allLive.length} {uiText("live")}</span>
        </div>
      </section>
    )}

    {stalePlaces.length > 0 && (
      <div className="sv-stale-banner" role="status">
        <Icon name="offline" size={14} />
        <span>{uiText("{0} unreachable {1}", stalePlaces.length, stalePlaces.length === 1 ? uiText("environment") : uiText("environments"))}</span>
        <div className="sv-stale-actions">
          <button type="button" className="secondary sv-recovery-btn" disabled={checking.length > 0 || removing.length > 0} onClick={() => void checkMany(stalePlaces)}>
            <Icon name="refresh" size={12} /><span>{uiText("Retry offline")}</span>
          </button>
          {confirmRemoveStale ? (
            <>
              <button type="button" className="text-button sv-recovery-link danger" disabled={removing.length > 0} onClick={() => void removeUnavailable()}>
                {removing.length > 0 ? uiText("Removing…") : uiText("Confirm remove ({0})", stalePlaces.length)}
              </button>
              <button type="button" className="text-button sv-recovery-link" disabled={removing.length > 0} onClick={() => setConfirmRemoveStale(false)}>
                {uiText("Cancel")}
              </button>
            </>
          ) : (
            <button type="button" className="text-button sv-recovery-link danger" disabled={removing.length > 0} onClick={() => setConfirmRemoveStale(true)}>
              {uiText("Remove unavailable")}
            </button>
          )}
        </div>
      </div>
    )}

    {allLive.length > 0 && <p className="sv-lede">{uiText("Changing default targets only affects newly started sessions.")}</p>}

    {(form === 'new' || (form && typeof form === 'object' && 'presetServer' in form)) && (
      <PlaceForm
        client={client}
        projectId={projectId}
        places={places.places}
        servers={servers}
        initialServer={typeof form === 'object' && 'presetServer' in form ? form.presetServer : undefined}
        onDone={(next, added) => { setForm(null); if (next) setPlaces(next); if (added) void check(added); }}
      />
    )}

    <ul className="sv-places" aria-label={uiText("Registered environments")}>
      <li className="sv-place sv-local" data-place-id="local" data-env-status="online">
        <div className="sv-place-head">
          <span className="sv-status-dot passed" aria-hidden="true" />
          <Icon name="monitor" size={15} />
          <strong>{uiText("This machine")}</strong>
          <span className="sv-state-pill online">{uiText("Online")}</span>
          <span className="sv-heartbeat" title={localHeartbeat ? new Date(localHeartbeat).toLocaleString() : uiText("Local runtime ready")}>
            <Icon name="clock" size={11} />
            <span>{localHeartbeat ? uiText("Heartbeat {0}", formatHeartbeatAge(localHeartbeat, nowMs)) : uiText("Local runtime")}</span>
          </span>
          {localUsedBy.length > 0 && (
            <span className="sv-default-tag">
              {localIsDefaultAll ? uiText("Default") : uiText("Default · {0}", localUsedBy.map(l => languageName[l]).join(' & '))}
            </span>
          )}
          <div className="sv-head-actions">
            {onOpenTerminal && (
              <button type="button" className="sv-action-btn" title={uiText("Open local terminal")} onClick={() => onOpenTerminal({ kind: 'local' })}>
                <Icon name="terminal" size={12} /><span>{uiText("Terminal")}</span>
              </button>
            )}
            {!localIsDefaultAll && (
              <button type="button" className="sv-action-btn" onClick={() => setDefaultAll('local')}>
                <Icon name="check" size={12} /><span>{uiText("Set as default")}</span>
              </button>
            )}
          </div>
        </div>
        {localLive.length > 0 && (
          <div className="sv-place-body">
            <Sessions sessions={localLive} />
          </div>
        )}
      </li>

      {places.places.map(place => {
        const busy = checking.includes(place.placeId), lost = sessionsOn(place.placeId).filter(s => s.ending === 'disconnected');
        const placeLive = sessionsOn(place.placeId).filter(s => s.state !== 'ended');
        const placeCkpts = checkpointsOn(place.placeId);
        const managed = place.via !== 'ssh' ? servers?.servers.find(s => s.server === place.destination) : undefined;
        const missingFromHoploom = isMissingHoploom(place);
        const isEditing = !!(form && typeof form === 'object' && 'placeId' in form && form.placeId === place.placeId);
        const isCollapsed = !isEditing && !!collapsedPlaces[place.placeId];
        const envStatus = placeStatus(place, placeLive, missingFromHoploom);
        const lastHb = placeHeartbeatAt(place, placeLive);
        const missing = place.check?.ok
          ? [place.check.r && place.check.jsonlite === false && 'jsonlite', place.check.python && place.check.matplotlib === false && 'matplotlib'].filter((x): x is string => Boolean(x))
          : [];
        const statusTone = busy ? 'checking' : envStatus === 'offline' ? 'problem' : envStatus === 'unchecked' ? 'idle' : (missing.length > 0 || !place.check?.r || !place.check?.python) && place.check ? 'warn' : 'passed';
        const usedBy = languages.filter(l => places.use[l] === place.placeId);
        const isDefaultAll = usedBy.length === languages.length;
        const offlineReason = problems[place.placeId]
          || (place.check && !place.check.ok ? place.check.problem : null)
          || (missingFromHoploom ? uiText("Hoploom cannot find {0}. Refresh saved hosts or edit.", place.destination) : null)
          || (lost[0] ? uiText("The {0} session lost its connection at {1}.", languageName[lost[0].language], at(lost[0].endedAt!)) : null);
        return <li key={place.placeId} data-place-id={place.placeId} data-env-status={envStatus} className={'sv-place' + (browsing?.placeId === place.placeId ? ' open' : '') + (isCollapsed ? ' collapsed' : '') + (envStatus === 'offline' ? ' is-offline' : '')}>
          {isEditing
            ? <PlaceForm client={client} projectId={projectId} places={places.places} servers={servers} editing={place} onDone={(next, changed) => { setForm(null); if (next) setPlaces(next); if (changed) void check(changed); }} />
            : <>
              <div className="sv-place-head">
                <button
                  type="button"
                  className="sv-collapse-btn"
                  aria-expanded={!isCollapsed}
                  aria-label={(isCollapsed ? uiText("Expand ") : uiText("Collapse ")) + place.label}
                  onClick={() => setCollapsedPlaces(prev => ({ ...prev, [place.placeId]: !prev[place.placeId] }))}
                >
                  <Icon name="chevron" size={12} />
                </button>
                <span className={'sv-status-dot ' + statusTone} aria-hidden="true" />
                <Icon name="server" size={15} />
                <strong title={place.label}>{place.label}</strong>
                <span className="sv-via">{place.via === 'ssh' ? 'SSH' : manager}</span>
                <span className={'sv-state-pill ' + (busy ? 'checking' : envStatus)}>
                  {busy ? uiText("Checking…") : envStatus === 'online' ? uiText("Online") : envStatus === 'offline' ? uiText("Offline") : uiText("Not checked")}
                </span>
                <span className="sv-heartbeat" title={lastHb ? uiText("Last heartbeat · {0}", new Date(lastHb).toLocaleString()) : uiText("No successful connection recorded yet")}>
                  <Icon name="clock" size={11} />
                  <span>{lastHb ? uiText("Heartbeat {0}", formatHeartbeatAge(lastHb, nowMs)) : uiText("No heartbeat yet")}</span>
                </span>
                <code className="sv-dest-chip" title={place.check?.host ? `${place.destination} · ${place.check.hasSlurm ? 'login ' : ''}${place.check.host}` : place.destination}>
                  {place.destination}{place.check?.host ? ` · ${place.check.host}` : ''}
                </code>
                {usedBy.length > 0 && (
                  <span className="sv-default-tag">
                    {isDefaultAll ? uiText("Default") : uiText("Default · {0}", usedBy.map(l => languageName[l]).join(' & '))}
                  </span>
                )}
                <div className="sv-head-actions">
                  {!isDefaultAll && (
                    <button type="button" className="sv-action-btn" onClick={() => setDefaultAll(place.placeId)}>
                      <Icon name="check" size={12} /><span>{uiText("Set as default")}</span>
                    </button>
                  )}
                  {onOpenTerminal && (
                    <button
                      type="button"
                      className="secondary sv-browse sv-terminal-btn"
                      title={uiText("Open terminal on {0}", place.label)}
                      onClick={() => onOpenTerminal({ kind: 'place', placeId: place.placeId, label: place.label, host: place.destination, via: place.via, folder: place.folder })}
                    >
                      <Icon name="terminal" size={13} /><span>{uiText("Terminal")}</span>
                    </button>
                  )}
                  <button type="button" className="secondary sv-browse" aria-pressed={onBrowse ? undefined : browsing?.placeId === place.placeId}
                    onClick={() => onBrowse ? onBrowse(place.placeId) : setBrowsing(browsing?.placeId === place.placeId ? null : { placeId: place.placeId, path: '' })}>
                    <Icon name="folder" size={13} />{onBrowse ? uiText("Open in Files") : uiText("Files")}
                  </button>
                  <button type="button" className="sv-action-btn" disabled={busy} title={place.check ? uiText("Checked {0} · {1} · {2} s", day(place.check.at), name(place.check.by), (place.check.ms / 1000).toFixed(1)) : uiText("Check server connection")} onClick={() => void check(place)}>
                    <Icon name="signal" size={13} /><span>{busy ? uiText("Checking…") : uiText("Check")}</span>
                  </button>
                  <button type="button" className="text-button sv-edit" title={uiText("Last set by {0} · {1}", name(place.by), day(place.at))} onClick={() => setForm(place)}>{uiText("Edit")}</button>
                  {confirmRemoveId === place.placeId ? (
                    <>
                      <button type="button" className="text-button sv-remove" disabled={removing.includes(place.placeId)} title={placeLive.length > 0 || placeCkpts.length > 0 ? uiText("Force remove {0} (detaches live sessions and discards bound checkpoints)", place.label) : uiText("Remove {0}", place.label)} onClick={() => void remove(place)}>
                        {removing.includes(place.placeId) ? uiText("Removing…") : uiText("Confirm remove")}
                      </button>
                      <button type="button" className="text-button sv-edit" disabled={removing.includes(place.placeId)} onClick={() => setConfirmRemoveId(null)}>
                        {uiText("Cancel")}
                      </button>
                    </>
                  ) : (
                    <button type="button" className="text-button sv-remove" disabled={removing.includes(place.placeId)} title={placeLive.length > 0 || placeCkpts.length > 0 ? uiText("Force remove {0} (detaches live sessions and discards bound checkpoints)", place.label) : uiText("Remove {0}", place.label)} onClick={() => setConfirmRemoveId(place.placeId)}>{uiText("Remove")}</button>
                  )}
                </div>
              </div>

              {!isCollapsed && <div className="sv-place-body">
                <div className="sv-spec-grid">
                  <div className="sv-spec-left">
                    <p className="sv-where" title={place.check?.folder ?? place.folder}>
                      <Icon name="folder" size={12} />
                      <span>{place.check?.folder ?? place.folder}</span>
                    </p>
                    <CheckLine check={place.check} busy={busy} name={name} skills={!!managed?.skills.length} />
                  </div>
                  {(place.slurm || place.check?.hasSlurm) && (
                    <div className="sv-spec-right">
                      {place.slurm ? (
                        <div className="sv-slurm-card">
                          <div className="sv-slurm-top">
                            <span className="sv-slurm-badge">Slurm</span>
                            <span className="sv-slurm-summary">{slurmSummary(place.slurm)}</span>
                          </div>
                          <span className="nb-meter-track" aria-hidden="true">
                            <span className="nb-meter-fill cpu" style={{ width: placeLive.length > 0 ? '55%' : '18%' }} />
                          </span>
                        </div>
                      ) : (
                        <p className="nb-no-job sv-slurm-hint">{uiText("Slurm detected · click Edit to configure resources")}</p>
                      )}
                    </div>
                  )}
                </div>

                <Sessions sessions={placeLive} />

                {(envStatus === 'offline' || lost.length > 0 || !!problems[place.placeId]) && (
                  <HostRecoveryBar
                    client={client}
                    projectId={projectId}
                    places={places}
                    onPlaces={setPlaces}
                    failedPlaceId={place.placeId}
                    failedLabel={place.label}
                    errorMessage={offlineReason}
                    retrying={busy}
                    onRetry={() => void check(place)}
                    onEditHost={() => setForm(place)}
                    onRemoveHost={() => void remove(place, true)}
                  />
                )}

                {(place.via !== 'ssh' && servers && (!managed || managed.skills.length > 0) || place.setup) && (
                  <div className="sv-meta-bar">
                    {place.via !== 'ssh' && servers && (managed
                      ? managed.skills.length > 0 && <SkillList server={managed.server} skills={managed.skills} reading={reading} onRead={setReading} />
                      : <p className="sv-skills-none">{toolProblem(servers) ?? uiText("Hoploom cannot find {0}. Refresh saved hosts or edit.", place.destination)}</p>)}
                    {place.setup && <details className="sv-setup"><summary>{uiText("Session setup")}</summary><pre>{place.setup}</pre></details>}
                  </div>
                )}
              </div>}
            </>}
        </li>;
      })}
    </ul>

    {unregisteredHosts.length > 0 && !form && (
      <section className="sv-available-section" aria-label={uiText("Saved hosts available to register")}>
        <header className="sv-available-head">
          <h3>{uiText("Saved hosts in {0}", manager)}</h3>
          <small>{uiText("Add a host to register it as an execution environment in this project.")}</small>
        </header>
        <ul className="sv-available-list">
          {unregisteredHosts.map(host => (
            <li key={host.server} className="sv-available-row">
              <Icon name="server" size={13} />
              <strong>{host.server}</strong>
              <span className="sv-available-meta">
                {[host.system, ...host.tags, host.skills.length > 0 ? uiText("{0} skills", host.skills.length) : ''].filter(Boolean).join(' · ') || uiText("Saved host")}
              </span>
              <div className="sv-available-actions">
                {onOpenTerminal && (
                  <button
                    type="button"
                    className="sv-action-btn"
                    title={uiText("Open terminal on {0}", host.server)}
                    onClick={() => onOpenTerminal({ kind: 'host', host: host.server, label: host.server, via: legacyCli(servers) ? 'serverctl' : 'hoploom' })}
                  >
                    <Icon name="terminal" size={12} /><span>{uiText("Terminal")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="sv-action-btn"
                  onClick={() => setForm({ presetServer: host.server })}
                >
                  <Icon name="plus" size={12} /><span>{uiText("Add to project")}</span>
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>
    )}
    {!places.places.length && !form && <p className="nb-empty-line">{uiText("Add a server to browse its files and run R or Python in a remote folder.")}</p>}
    {reading && <SkillReader key={reading.server + '/' + reading.name} client={client} projectId={projectId} server={reading.server} name={reading.name} onClose={() => { setReading(null); void readServers(); }} />}
    {browsing && places.places.some(p => p.placeId === browsing.placeId) && <ServerFiles key={browsing.placeId} client={client} projectId={projectId} place={places.places.find(p => p.placeId === browsing.placeId)!} start={browsing.path} focus={browsing.focus}
      copies={places.copies.filter(c => c.placeId === browsing.placeId)} onCopied={copy => setPlaces(now => now && { ...now, copies: [...now.copies.filter(c => c.to !== copy.to), copy] })} onPath={onPath} />}
  </div>;
}

// The skills bound to a server in Hoploom: how that server is used, for the person and the Agent.
function SkillList({ server, skills, reading, onRead }: { server: string; skills: Skill[]; reading: { server: string; name: string } | null; onRead: (skill: { server: string; name: string } | null) => void }) {
  if (!skills.length) return <p className="sv-skills-none">{uiText("No skills are bound to")} {server} {uiText("in Hoploom.")}</p>;
  return <div className="sv-skills" role="group" aria-label={uiText("Skills for {0}", server)}>
    <small>{uiText("Skills")}</small>
    {skills.map(skill => {
      const open = reading?.server === server && reading.name === skill.name;
      return <button key={skill.name} type="button" className={skill.status === 'ready' ? '' : 'problem'} aria-pressed={open} title={skill.problem ?? skill.description} onClick={() => onRead(open ? null : { server, name: skill.name })}>
        <Icon name="book" size={12} />{skill.name}{skill.status !== 'ready' && ` · ${skill.status}`}</button>;
    })}
  </div>;
}

// One skill as its file reads now, without its header.
function SkillReader({ client, projectId, server, name, onClose }: { client: UiClient; projectId: string; server: string; name: string; onClose: () => void }) {
  const [skill, setSkill] = useState<KernelOutputs['kernel.server.skill'] | null>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => { call(client, 'kernel.server.skill', { projectId, server, name }).then(setSkill, error => setProblem(failure(error))); }, [client, projectId, server, name]);
  const { markdown } = useShell(), body = skill?.text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '') ?? '';
  return <section className="sv-reader" aria-label={uiText("{0}, a skill for {1}", name, server)}>
    <header>
      <h3><Icon name="book" size={14} />{name}</h3>
      <button className="text-button" onClick={onClose}>{uiText("Close")}</button>
    </header>
    {problem ? <p className="inline-error" role="alert">{problem}</p> : !skill ? <p className="nb-empty-line">{uiText("Reading the skill…")}</p> : <>
      {skill.description && <p className="sv-reader-what">{skill.description}</p>}
      <div className="sv-reader-body">{markdown ? markdown(body) : <pre className="sv-reader-text">{body}</pre>}</div>
      <p className="nb-note">{uiText("Bound to")} {server} {uiText("in Hoploom ·")} <code>{skill.path}</code>{uiText(". The Agent is asked to read it before working there.")}</p>
    </>}
  </section>;
}

function CheckLine({ check, busy, name, skills }: { check: Check | null; busy: boolean; name: (by: string) => string; skills: boolean }) {
  if (busy && !check) return <p className="sv-check">{uiText("Connecting…")}</p>;
  if (!check) return <p className="sv-check">{uiText("Not checked yet.")}</p>;
  const missing = [check.r && check.jsonlite === false && 'jsonlite (R)', check.python && check.matplotlib === false && 'matplotlib (Python)'].filter((x): x is string => Boolean(x));
  const skillTip = skills ? uiText("The server's skills may describe how to configure runtimes or packages in Session setup.") : undefined;
  return <div className={'sv-check' + (check.ok ? ' passed' : ' problem')}>
    {check.ok ? (
      <div className="sv-runtime-pills">
        {check.system && <span className="sv-pill">{check.system}</span>}
        <span className={'sv-pill' + (check.r ? ' ok' : ' warn')} title={!check.r ? skillTip : undefined}>
          {check.r ? check.r.replace(/^R version (\S+).*$/, 'R $1') : uiText("No R")}
        </span>
        <span className={'sv-pill' + (check.python ? ' ok' : ' warn')} title={!check.python ? skillTip : undefined}>
          {check.python ?? uiText("No Python")}
        </span>
        {missing.map(m => (
          <span key={m} className="sv-pill warn" title={skillTip ? uiText("Not installed on login host. {0}", skillTip) : uiText("Not installed on login host")}>
            {uiText("Missing")} {m}
          </span>
        ))}
        <span className="sv-checked-at" title={uiText("Checked by {0} in {1} s", name(check.by), (check.ms / 1000).toFixed(1))}>
          {busy ? uiText("Checking…") : `${day(check.at)} · ${(check.ms / 1000).toFixed(1)}s`}
        </span>
      </div>
    ) : (
      <p className="sv-check-err">{check.problem} <small>{busy ? uiText("Checking…") : `${day(check.at)} · ${(check.ms / 1000).toFixed(1)}s`}</small></p>
    )}
  </div>;
}

function Sessions({ sessions }: { sessions: Session[] }) {
  const live = sessions.filter(s => s.state !== 'ended');
  if (!live.length) return null;
  return <ul className="sv-sessions">{live.map(s => {
    const held = s.variables.reduce((sum, v) => sum + v.bytes, 0);
    const vals = s.variables.length + s.variablesOmitted;
    return <li key={s.sessionId} className={'sv-session-row ' + s.state}>
      <span className={'nb-dot ' + s.state} aria-hidden="true" />
      <span className={'nb-lang ' + s.language}>{languageName[s.language]}</span>
      <strong>{versionOf(s)}</strong>
      <span className="sv-session-state">{s.state === 'busy' ? uiText("running") : s.state === 'starting' ? uiText("starting") : uiText("idle")}</span>
      {s.host && s.place && <code className="sv-session-host">{s.host}{s.pid ? `:${s.pid}` : ''}</code>}
      <span className="sv-session-stats">
        <span>{vals} {vals === 1 ? uiText("val") : uiText("vals")}{held > 0 ? ` · ${bytesText(held)}` : ''}</span>
        <span className="nb-meter-track micro" aria-hidden="true"><span className={'nb-meter-fill ' + (s.state === 'busy' ? 'cpu' : 'mem')} style={{ width: s.state === 'busy' ? '64%' : held > 0 ? '26%' : '10%' }} /></span>
      </span>
    </li>;
  })}</ul>;
}

// A place is named by the person here, or by the Agent through the same operation.
function PlaceForm({ client, projectId, places, servers, editing, initialServer, onDone }: { client: UiClient; projectId: string; places: Place[]; servers: Servers | null; editing?: Place; initialServer?: string; onDone: (places: Places | null, changed?: Place) => void }) {
  const [label, setLabel] = useState(editing?.label ?? initialServer ?? '');
  const [destination, setDestination] = useState(editing?.destination ?? initialServer ?? '');
  const [ssh, setSsh] = useState(editing?.via === 'ssh');
  const [filter, setFilter] = useState('');
  const [folder, setFolder] = useState(editing?.folder ?? '~/');
  const [setup, setSetup] = useState(editing?.setup ?? '');
  const [scheduled, setScheduled] = useState(!!(editing?.slurm || editing?.check?.hasSlurm));
  const [partition, setPartition] = useState(editing?.slurm?.partition ?? '');
  const [cpus, setCpus] = useState(String(editing?.slurm?.cpus ?? 1));
  const [memory, setMemory] = useState(String(editing?.slurm?.memoryMiB ?? 2048));
  const [minutes, setMinutes] = useState(String(editing?.slurm?.minutes ?? 30));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [reading, setReading] = useState<{ server: string; name: string } | null>(null);
  const id = useId();
  const managed = !ssh && servers?.servers.find(s => s.server.toLowerCase() === destination.trim().toLowerCase());
  const matches = servers?.servers.filter(s => [s.server, ...s.tags].join(' ').toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  const saved = !!editing && editing.via !== 'ssh' && editing.destination === destination;
  const ready = ssh ? !!destination.trim() : !!managed || saved;
  // The place's id comes from its name, and stays when it is renamed.
  const placeId = editing?.placeId ?? (() => {
    const base = (label.trim() || destination.split(/[@:/]/).filter(Boolean).at(-1) || 'server').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 28) || 'server';
    let candidate = base === 'local' ? 'local-server' : base, n = 2;
    while (places.some(p => p.placeId === candidate)) candidate = `${base}-${n++}`;
    return candidate;
  })();
  async function save() {
    if (!ready || busy) return;
    setBusy(true); setProblem('');
    try {
      const next = await call(client, 'kernel.place.set', { projectId, place: { placeId, via: ssh ? 'ssh' : legacyCli(servers) ? 'serverctl' : 'hoploom', label: label.trim() || destination.trim(), destination: destination.trim(), folder: folder.trim(), setup,
        ...(scheduled ? { slurm: { partition: partition.trim(), cpus: Number(cpus), memoryMiB: Number(memory), minutes: Number(minutes) } } : editing?.slurm ? { slurm: null } : {}) } });
      onDone(next, next.places.find(p => p.placeId === placeId));
    } catch (error) { setProblem(failure(error)); }
    finally { setBusy(false); }
  }
  return <form className="sv-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <h3>{editing ? uiText("Edit {0}", editing.label) : uiText("Add a server")}</h3>
    <div className="sv-modes" role="group" aria-label={uiText("Connection")}>
      {[false, true].map(direct => <button key={String(direct)} type="button" aria-pressed={ssh === direct}
        onClick={() => { if (direct !== ssh) { setSsh(direct); setDestination(''); setReading(null); setFilter(''); setProblem(''); } }}>
        {direct ? 'SSH' : 'Hoploom'}</button>)}
    </div>
    {ssh ? <>
      <label htmlFor={id + 'd'}>{uiText("SSH destination")}<small>{uiText("Uses your SSH config, keys and agent.")}</small></label>
      <input id={id + 'd'} value={destination} onChange={e => setDestination(e.target.value)} placeholder={uiText("lab-server or me@lab.example.org")} autoComplete="off" spellCheck={false} required />
    </> : <>
      <label htmlFor={id + 'd'}>{uiText("Saved host")}{destination && <small>{uiText("Selected ·")} {destination}</small>}</label>
      <input id={id + 'd'} type="search" value={filter} onChange={e => { setFilter(e.target.value); setDestination(''); setReading(null); }} placeholder={uiText("Find a host or tag")} autoComplete="off" spellCheck={false} />
      {!servers ? <p className="nb-empty-line">{uiText("Reading hosts…")}</p> : !servers.tool.ok
        ? <p className="inline-error" role="alert">{toolProblem(servers) ?? uiText("Hoploom was not found. Install it or choose SSH.")}</p>
        : !matches.length ? <p className="nb-empty-line">{filter ? uiText("No matching hosts.") : uiText("No hosts saved in Hoploom.")}</p>
        : <div className="sv-managed" role="group" aria-label={uiText("Saved hosts")}>
          {matches.map(s => <button key={s.server} type="button" aria-pressed={destination === s.server} onClick={() => { setDestination(s.server); setReading(null); }}>
            <strong>{s.server}</strong><span>{[s.system, ...s.tags].filter(Boolean).join(' · ')}</span>{destination === s.server && <Icon name="check" size={14} />}</button>)}
        </div>}
    </>}
    {managed && managed.skills.length > 0 && <SkillList server={managed.server} skills={managed.skills} reading={reading} onRead={setReading} />}
    {reading && <SkillReader key={reading.server + '/' + reading.name} client={client} projectId={projectId} server={reading.server} name={reading.name} onClose={() => setReading(null)} />}
    <label htmlFor={id + 'f'}>{uiText("Remote folder")}<small>{uiText("Files and new sessions start here. ~ is your home folder.")}</small></label>
    <input id={id + 'f'} value={folder} onChange={e => setFolder(e.target.value)} placeholder="~/projects/rnaseq" autoComplete="off" spellCheck={false} required />
    <label htmlFor={id + 'n'}>{uiText("Display name")}</label>
    <input id={id + 'n'} value={label} onChange={e => setLabel(e.target.value)} placeholder={destination || uiText("Lab server")} maxLength={80} />
    <label htmlFor={id + 'route'}>{uiText("New R and Python sessions")}</label>
    <select id={id + 'route'} value={scheduled ? 'slurm' : 'direct'} onChange={e => setScheduled(e.target.value === 'slurm')}>
      <option value="direct" disabled={editing?.check?.hasSlurm && editing.destination === destination}>{uiText("Direct connection")}</option>
      <option value="slurm">{uiText("Slurm compute node")}</option>
    </select>
    {scheduled && <>
      <label htmlFor={id + 'partition'}>{uiText("Partition")}<small>{uiText("Each session requests one node. If Slurm cannot allocate it, the session stays stopped.")}</small></label>
      <input id={id + 'partition'} value={partition} onChange={e => setPartition(e.target.value)} required maxLength={63} pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]*" />
      <div className="sv-limits">
        <label>CPUs<input type="number" required min={1} max={1024} value={cpus} onChange={e => setCpus(e.target.value)} /></label>
        <label>{uiText("RAM (MiB)")}<input type="number" required min={1} max={16777216} value={memory} onChange={e => setMemory(e.target.value)} /></label>
        <label>{uiText("Time (min)")}<input type="number" required min={1} max={525600} value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
      </div>
    </>}
    <label htmlFor={id + 's'}>{uiText("Session setup")}<small>{scheduled ? uiText("Runs on the allocated node. Check only inspects the login host.") : uiText("Optional shell commands run before each check and new session.")}</small></label>
    <textarea id={id + 's'} value={setup} onChange={e => setSetup(e.target.value)} rows={2} placeholder={'module load R/4.3\nconda activate rnaseq'} spellCheck={false} />
    {problem && <p className="inline-error" role="alert">{problem}</p>}
    <div className="sv-form-foot">
      <button type="button" className="text-button" onClick={() => onDone(null)}>{uiText("Cancel")}</button>
      <button type="submit" className="primary" disabled={busy || !ready || !folder.trim()}>{busy ? uiText("Saving…") : editing ? uiText("Save and check") : uiText("Add and check")}</button>
    </div>
  </form>;
}

// Keep only directory metadata in this browser. Revalidate on every visit,
// sharing an outstanding read across remounts. Saves and explicit refreshes
// always start a newer read, even if an older one hasn't finished.
type RecentFolder = { listing?: Listing; pending?: Promise<Listing> };
const recentFolders = new WeakMap<UiClient, Map<string, RecentFolder>>();
const folderHistoryLimit = 8, folderPreviewMs = 5 * 60_000;
function preview(client: UiClient, key: string) {
  const listing = recentFolders.get(client)?.get(key)?.listing;
  return listing && Math.abs(Date.now() - Date.parse(listing.readAt)) < folderPreviewMs ? listing : null;
}
function readFolder(client: UiClient, key: string, input: { projectId: string; placeId: string; path: string }, refresh: boolean) {
  const history = recentFolders.get(client) ?? new Map<string, RecentFolder>();
  recentFolders.set(client, history);
  const previous = history.get(key);
  if (!refresh && previous?.pending) return previous.pending;
  const pending = call(client, 'kernel.place.list', input, AbortSignal.timeout(35000));
  const entry = { listing: previous?.listing, pending };
  history.delete(key);
  history.set(key, entry);
  if (history.size > folderHistoryLimit) history.delete(history.keys().next().value!);
  pending.then(listing => {
    if (history.get(key) === entry) history.set(key, { listing });
  }, () => {
    if (history.get(key) === entry) history.delete(key);
  });
  return pending;
}

// Shared by the host's Files view and standalone Servers. Listing never runs setup or copies data.
// Treat a new source as a new browser even when it has the same place id.
export function ServerFiles(props: {
  client: UiClient; projectId: string; place: Place; start: string; focus?: string; copies: Places['copies'];
  onCopied: (copy: Places['copies'][number]) => void; onPath?: (path: string) => void;
  onOpen?: (path: string) => Promise<void>;
  documents?: ReadonlyArray<{ id: string; path: string; diskDigest: string | null }>;
  onFolder?: (path: string) => void; pathAction?: (path: string) => ReactNode;
  canCopy?: boolean; dirty?: ReadonlySet<string>; activePath?: string | null;
}) {
  const { place, projectId, start } = props;
  const source = JSON.stringify([projectId, place.placeId, place.destination, place.folder, place.via, place.at]);
  return <Folder key={source + start} source={source} {...props} />;
}

function Folder({ client, projectId, place, start, focus, copies, onCopied, onPath, onOpen, documents, onFolder, pathAction, canCopy = true, dirty, activePath, source }: Parameters<typeof ServerFiles>[0] & { source: string }) {
  const [path, setPath] = useState(start);
  const [listing, setListing] = useState(() => preview(client, source + start));
  const [reading, setReading] = useState(true);
  const [problem, setProblem] = useState('');
  const [query, setQuery] = useState('');
  const [copying, setCopying] = useState('');
  const [opening, setOpening] = useState('');
  const busy = !!copying || !!opening;
  const [round, setRound] = useState(0);
  const [copyProblem, setCopyProblem] = useState('');
  const focused = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let live = true;
    setReading(true); setProblem('');
    readFolder(client, source + path, { projectId, placeId: place.placeId, path }, round > 0)
      .then(value => { if (live) setListing(value); }, error => { if (live) { setListing(null); setProblem(failure(error)); } })
      .finally(() => { if (live) setReading(false); });
    return () => { live = false; };
  }, [client, projectId, place.placeId, source, path, round]);
  // Only a changed saved digest in this folder requires a fresh listing. Typing,
  // undo and requests elsewhere in the project must not poll the server.
  const versions = useRef(new Map<string, string | null>());
  useEffect(() => {
    if (!documents) return;
    const parent = 'server://' + place.placeId + '/' + (path ? path + '/' : '');
    const current = documents.filter(d => d.path.slice(0, d.path.lastIndexOf('/') + 1) === parent);
    if (current.some(d => versions.current.has(d.id) && versions.current.get(d.id) !== d.diskDigest)) setRound(n => n + 1);
    versions.current = new Map(current.map(d => [d.id, d.diskDigest]));
  }, [documents, place.placeId, path]);
  useEffect(() => { focused.current?.scrollIntoView({ block: 'nearest' }); }, [focus, listing]);
  const go = (folder: string) => {
    setQuery(''); setCopyProblem('');
    if (folder === path) { setRound(n => n + 1); return; }
    setListing(preview(client, source + folder)); setRound(0); setPath(folder); onFolder?.(folder);
  };
  const parts = path ? path.split('/') : [];
  async function openFile(file: string) {
    setOpening(file); setCopyProblem('');
    try { await onOpen!(file); }
    catch (error) { if (mounted.current) setCopyProblem(failure(error)); }
    finally { if (mounted.current) setOpening(''); }
  }
  async function copyFile(file: string) {
    setCopying(file); setCopyProblem('');
    try {
      const { copy } = await call(client, 'kernel.place.copy', { projectId, placeId: place.placeId, path: file }, AbortSignal.timeout(605000));
      if (mounted.current) { onCopied(copy); onPath?.(copy.to); }
    } catch (error) { if (mounted.current) setCopyProblem(failure(error)); }
    finally { if (mounted.current) setCopying(''); }
  }
  const words = query.trim().toLocaleLowerCase();
  const entries = listing?.entries.filter(e => e.name.toLocaleLowerCase().includes(words)) ?? [];
  const known = new Map(copies.filter(c => c.placeId === place.placeId).map(c => [c.path, c]));
  const root = place.check?.folder ?? place.folder;
  return <section className="sv-files" aria-label={uiText("Files on {0}", place.label)}>
    <header>
      <label className="sv-search"><Icon name="search" size={14} />
        <input type="search" placeholder={uiText("Filter this folder")} aria-label={uiText("Filter remote folder")} spellCheck={false} value={query} onChange={e => setQuery(e.target.value)} />
      </label>
      <button className="text-button" disabled={reading} aria-busy={reading} aria-label={uiText("Refresh remote folder")} title={reading ? uiText("Refreshing…") : uiText("Refresh remote folder")} onClick={() => setRound(n => n + 1)}><Icon name="refresh" size={15} /></button>
    </header>
    <nav className="sv-crumbs" aria-label={uiText("Remote folder")}>
      <button title={root} disabled={busy} onClick={() => go('')}><Icon name="server" size={13} />{root.split('/').filter(Boolean).at(-1) || '/'}</button>
      {parts.map((part, i) => <span key={i}>/<button disabled={busy} onClick={() => go(parts.slice(0, i + 1).join('/'))}>{part}</button></span>)}
      {pathAction?.(listing?.folder ?? [root, path].filter(Boolean).join('/'))}
    </nav>
    {reading && !listing && <p className="sv-message" role="status">{uiText("Reading")} {place.label}…</p>}
    {problem && <p className="inline-error" role="alert">{problem} <button className="text-button" onClick={() => setRound(n => n + 1)}>{uiText("Try again")}</button></p>}
    {copyProblem && <p className="inline-error" role="alert">{copyProblem}</p>}
    {listing && !problem && <ul className="sv-entries" aria-label={uiText("Contents of {0}", listing.folder)}>
      {!entries.length && <li className="sv-message">{words ? uiText("No matching names.") : uiText("This folder is empty.")}</li>}
      {entries.map(entry => {
        const file = path ? path + '/' + entry.name : entry.name;
        const copy = known.get(file), folder = entry.kind === 'folder' || entry.kind === 'link';
        const changed = copy && (copy.bytes !== entry.bytes || copy.modifiedAt !== entry.modifiedAt);
        const serverPath = 'server://' + place.placeId + '/' + file;
        const selected = (focus === entry.name && path === start) || activePath === serverPath || (copy && activePath === copy.to);
        const blocked = copy && dirty?.has(copy.to);
        const description = folder ? uiText("Open folder") : onOpen ? uiText("Edit on server") : copy ? uiText("Open local copy") : uiText("Copy to project and open");
        return <li key={file} className={selected ? 'focus' : ''}>
          <button ref={focus === entry.name ? focused : undefined} className="sv-entry" data-kind={entry.kind} title={`${description} · ${file}`}
            disabled={busy || (!folder && (entry.kind !== 'file' || (!onOpen && !copy && !canCopy)))}
            onClick={() => folder ? go(file) : onOpen ? void openFile(file) : copy ? onPath?.(copy.to) : void copyFile(file)}>
            <Icon name={folder ? (entry.kind === 'link' ? 'link' : 'folder') : /\.(csv|tsv|parquet|xlsx?)$/i.test(file) ? 'table' : /\.(r|py|js|sh)$/i.test(file) ? 'code' : 'file'} size={15} />
            <FileName name={entry.name} />
          </button>
          {opening === file ? <small role="status">{uiText("Opening…")}</small> : copying === file ? <small role="status">{uiText("Copying…")}</small> : copy
            ? <button className={'sv-copy' + (changed ? ' changed' : '')} disabled={!canCopy || busy || blocked}
              title={blocked ? uiText("Save or discard your unsaved changes first") : uiText("Update local copy · {0} · copied {1}", copy.to, day(copy.copiedAt))}
              aria-label={uiText("Update local copy of {0}", entry.name)} onClick={() => void copyFile(file)}>
              {blocked ? uiText("Unsaved") : changed ? uiText("Changed") : uiText("Copied")}<Icon name="refresh" size={12} /></button>
            : <small className="sv-size">{entry.kind === 'file' ? size(entry.bytes) : ''}</small>}
          {onOpen && dirty?.has(serverPath) && <small className="sv-draft">{uiText("Draft")}</small>}
          {onOpen && canCopy && !copy && entry.kind === 'file' && <button className="sv-copy sv-download" disabled={busy}
            aria-label={uiText("Copy {0} to project", entry.name)} title={uiText("Copy to project and open locally")} onClick={() => void copyFile(file)}><Icon name="download" size={14} /></button>}
          <small className="sv-date">{entry.modifiedAt ? day(entry.modifiedAt) : ''}</small>
          {pathAction?.(file)}
        </li>;
      })}
      {(listing.omitted > 0 || listing.cut) && <li className="sv-message">{listing.omitted > 0 ? uiText("{0} more entries are not listed.", listing.omitted) : uiText("The listing reached its size limit.")}</li>}
    </ul>}
    <p className="sv-message sv-foot">{onOpen ? <>{uiText("Text saves to")} <strong>{place.label}</strong>.{canCopy && (" " + uiText("Use the download button for a local copy."))}</> : canCopy ? <>{uiText("Files open as local copies in")} <code>remote/{place.placeId}/</code>{uiText(". Edits stay local.")}</> : uiText("You can browse this folder and open existing copies.")}</p>
  </section>;
}
