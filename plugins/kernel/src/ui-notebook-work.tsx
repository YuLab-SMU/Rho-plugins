import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useState } from 'react';
import { Icon } from './ui-icons.js';
import { askCell } from './ui-notebook-target.js';
import { notebookName } from './ui-notebook-pick.js';
import { call, agentNames, when, versionOf, type UiClient, type UiSnapshot, type KernelOutputs } from './ui-base.js';
import type { NotebookNames } from './ui-kernel-read.js';

// What was done in the project's live sessions, for the Overview: where each session with cells
// runs and what it holds, and the newest cells by their purpose. Work done only in the Notebook,
// on this machine or on a server, is work. One small read follows the project's records; a read
// never starts a session.
export const notebookWorkLimits = { cells: 3, sessions: 4 };
type Read = KernelOutputs['kernel.read'];
type Cell = Read['cells'][number];
const browser = 'browser:local';
const stateWords: Partial<Record<Cell['state'], string>> = { get queued() { return uiText("waiting"); }, get running() { return uiText("running"); }, get error() { return uiText("ended with an error"); }, get interrupted() { return uiText("interrupted"); }, get 'not-run'() { return uiText("not run"); }, get unknown() { return uiText("outcome unknown"); } };

export interface NotebookWork { read: Read | null; problem: string; cells: number }
export function useNotebookWork(client: UiClient, projectId: string, cursor: number, enabled: boolean): NotebookWork {
  const [state, setState] = useState<{ read: Read | null; problem: string }>({ read: null, problem: '' });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    call(client, 'kernel.read', { projectId, limit: notebookWorkLimits.cells }).then(read => { if (current) setState({ read, problem: '' }); },
      error => { if (current) setState(s => ({ ...s, problem: error instanceof Error ? error.message : uiText("The Notebook could not be read.") })); });
    return () => { current = false; };
  }, [client, projectId, cursor, enabled]);
  return { ...state, cells: state.read ? state.read.cells.length + state.read.omitted : 0 };
}

const firstLine = (code: string) => code.split('\n').map(line => line.trim()).find(line => line && !line.startsWith('#')) ?? uiText("A cell");

export function NotebookWorkSection({ work, snapshot, names, onOpen }: { work: NotebookWork; snapshot: UiSnapshot; names?: NotebookNames; onOpen: (notebook?: string | null) => void }) {
  const { read, problem, cells } = work;
  if (!cells && !problem) return null;
  const agents = agentNames(snapshot);
  const author = (by: string) => by === browser ? uiText("You") : agents.get(by) ?? uiText("An Agent");
  // Sessions that ran cells, the live ones first, then the newest.
  const sessions = [...(read?.sessions ?? [])].filter(s => s.cells > 0)
    .sort((a, b) => Number(a.state === 'ended') - Number(b.state === 'ended') || b.startedAt.localeCompare(a.startedAt)).slice(0, notebookWorkLimits.sessions);
  const newest = [...(read?.cells ?? [])].reverse(), earlier = Math.max(0, cells - newest.length);
  const labels = [...new Set([
    ...sessions.map(session => notebookName(session.notebook, names)),
    ...(read?.cells ?? []).map(cell => notebookName(cell.notebook, names)),
  ])];
  const heading = labels.length === 1 ? labels[0] : labels.length > 1 ? uiText("Notebooks") : uiText("Notebook");
  return <section className="project-section notebook-work" aria-labelledby="notebook-work-title">
    <div className="section-heading"><h2 id="notebook-work-title">{heading}</h2><button className="text-button" onClick={() => onOpen()}>{uiText("Open Notebook")}</button></div>
    {problem && <p role="alert">{problem}</p>}
    {/* A live session runs on this machine unless a server runs it. An ended one may come with a
        copied project, such as the one Rho ships, so it names only the server it ran on. */}
    {sessions.length > 0 && <ul className="notebook-work-sessions">{sessions.map(s => <li key={s.sessionId}>
      <Icon name={s.place ? 'server' : 'code'} size={15} />
      <span><strong>{notebookName(s.notebook, names)}</strong> · {versionOf(s)} {s.place ? (uiText("on") + " ") + s.place.label : s.state !== 'ended' ? uiText("on this machine") : ''}</span>
      <small>{s.state === 'ended' ? uiText("ended") : s.state} · {s.cells} {s.cells === 1 ? uiText("cell") : uiText("cells")}{s.state !== 'ended' ? ` · ${s.variables.length + s.variablesOmitted} ${s.variables.length + s.variablesOmitted === 1 ? uiText("value") : uiText("values")}` : ''}</small>
    </li>)}</ul>}
    {newest.length > 0 && <div className="activity-list">{newest.map(cell => <button className="activity-row" key={cell.cellId} onClick={() => { askCell(cell.cellId); onOpen(cell.notebook ?? null); }}>
      <span className={'activity-symbol' + (cell.state === 'running' || cell.state === 'queued' ? ' active' : '')}><Icon name="code" size={16} /></span>
      <span className="activity-name"><strong>{cell.purpose || firstLine(cell.code)}</strong>
        <small>{author(cell.by)} · {when(cell.endedAt ?? cell.startedAt ?? cell.queuedAt).text}{stateWords[cell.state] ? ' · ' + stateWords[cell.state] : ''}</small></span>
      <Icon name="chevron" size={13} />
    </button>)}</div>}
    {earlier > 0 && <p className="quiet-empty">{earlier} {uiText("earlier")} {earlier === 1 ? uiText("cell") : uiText("cells")} {uiText("in the Notebook")}</p>}
  </section>;
}
