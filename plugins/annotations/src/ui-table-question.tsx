import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
// Optional UI: a table question uses the Documents draft, immutable Annotations thread
// and Agent context. There is no browser-owned copy of its text or delivery state.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DocumentEditorView } from '@rho-workspace/plugin-documents/ui';
type Ref = { id: string; version: string };
interface Client { call(method: string, input: any): Promise<any> }
interface Props {
  projectId: string; viewId: string; resource: Ref; client: Client; principalId?: string;
  documents: { id: string; version: number }[]; threads: any[]; contexts: any[];
  onOpenResource?: (ref: Ref) => void; onRoutedQuestion?: () => void; enabled: boolean;
  // Where the host keeps this view's own controls; without one they stay above the thread.
  headerTarget?: HTMLElement | null; onReview?: (annotationId: string) => void;
  // The selection channel the host assigns to this table (shared by views of its version).
  selectionScope?: { kind: 'shared'; id: string };
}
interface Intent { id: string; path: string; anchor: { kind: 'table'; resource: Ref; entities: string[] }; input?: any; contextId?: string }

const questionStyles = `
.table-question { display: flex; flex-direction: column; font-family: var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif); font-size: 12.5px; color: var(--color-ink, #202927); }
.table-question:empty { display: none; }
.table-question-actions { order: 2; display: inline-flex; align-items: center; gap: 4px; flex: none; }
.table-question-alert { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0; padding: 6px 12px; border-bottom: 1px solid var(--color-divider, #edf0ee); background: color-mix(in srgb, var(--color-failed, #b13f38) 8%, var(--color-surface, #fff)); color: var(--color-failed, #b13f38); font-size: 12px; }
.table-question-alert button { min-height: 20px; padding: 0 6px; border: 0; border-radius: 5px; background: transparent; color: inherit; font-size: 14px; line-height: 1; cursor: pointer; }
.table-question-alert button:hover { background: color-mix(in srgb, var(--color-failed, #b13f38) 14%, transparent); }
.table-question-compose, .table-question-thread { padding: 10px 12px; border-bottom: 1px solid var(--color-divider, #edf0ee); background: var(--color-well, #f3f5f5); display: flex; flex-direction: column; gap: 8px; }
.table-question-compose p, .table-question-thread p { margin: 0; }
.table-question-editor { border: 1px solid var(--color-control-border, #cbd3ce); border-radius: 7px; background: var(--color-surface, #fff); overflow: hidden; min-height: 72px; }
.table-question-reply { padding: 8px 10px; border-left: 2px solid var(--color-accent, #1e6b52); border-radius: 0 6px 6px 0; background: var(--color-surface, #fff); display: flex; flex-direction: column; gap: 4px; }
.table-question-handoff { display: flex; align-items: center; gap: 8px; margin: 0; }
.table-question details { font-size: 11.5px; color: var(--color-meta, #68736f); }
`;
let questionStylesAdded = false;
function ensureQuestionStyles() {
  if (questionStylesAdded || typeof document === 'undefined') return;
  questionStylesAdded = true;
  const s = document.createElement('style'); s.dataset.owner = 'rho-plugins.annotations.table-question'; s.textContent = questionStyles; document.head.appendChild(s);
}
// The Agent learns of a question when the person hands it over: MCP gives Rho no way to push
// one into a conversation. The request names the context by its identity, which is the Agent's
// to read, so the identity goes to the clipboard rather than onto the page.
// Contexts are listed per browser session: a question sent from another session has none here,
// so copying prepares this session's context first, under the question's own changeId.
function CopyRequest({ contextId, prepare }: { contextId?: string; prepare: () => Promise<string> }) {
  const [copied, setCopied] = useState(false), [problem, setProblem] = useState('');
  async function copy() {
    setProblem('');
    try {
      const id = contextId ?? await prepare();
      await navigator.clipboard.writeText(`Answer my question in Rho: read context ${id}. It holds the table version, the rows I asked about and my question. Reply to it with annotation.reply, and link any new result you make.`); setCopied(true);
    } catch { setProblem(uiText("Could not copy. Try again.")); }
  }
  return <p className="table-question-handoff"><button onClick={copy}>{copied ? uiText("Copied") : uiText("Copy request for the Agent")}</button>{problem && <span role="alert"> {problem}</span>}</p>;
}
export function TableQuestion({ projectId, viewId, resource, client, principalId, documents, threads, contexts, onOpenResource, onRoutedQuestion, enabled, headerTarget, selectionScope, onReview }: Props) {
  ensureQuestionStyles();
  const key = ['rho-table-question/1', projectId, principalId, viewId, resource.id, resource.version].join(':');
  const [intent, setIntent] = useState<Intent | null>(() => { try { return JSON.parse(sessionStorage.getItem(key) ?? 'null'); } catch { return null; } });
  // Open while the person is writing or retrying; a submitted question folds to one status line
  // so the table it is about keeps the screen.
  const [expanded, setExpanded] = useState(!!intent && !intent.contextId), [documentId, setDocumentId] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const guard = useRef(false), draft = useRef<{ version: number | null; ready: boolean }>({ version: null, ready: false });
  const [ready, setReady] = useState(false);
  const onDraftState = useCallback((state: { version: number | null; ready: boolean }) => { draft.current = state; setReady(state.ready); }, []);
  function remember(next: Intent) {
    if (new TextEncoder().encode(JSON.stringify(next)).length > 16384) throw new Error(uiText("The 16 KiB question intent limit was reached. Select fewer rows; existing drafts are kept."));
    sessionStorage.setItem(key, JSON.stringify(next)); setIntent(next);
  }
  // Opening a known draft is idempotent; a refresh never resubmits a question.
  useEffect(() => {
    if (!intent) return;
    let live = true;
    client.call('document.open', { projectId, path: intent.path }).then(d => { if (live) setDocumentId(d.id); }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [client, projectId, intent?.path]);
  async function begin() {
    if (guard.current) return;
    guard.current = true; setBusy(true); setError('');
    try {
      const channel = await client.call('interaction.selection.read', { projectId, scope: selectionScope ?? { kind: 'shared', id: viewId } });
      const selected = channel.selection;
      if (!selected?.entities?.length || selected.resource?.id !== resource.id || selected.resource.version !== resource.version) throw new Error(uiText("Select rows in this table version before asking."));
      const id = 'q-' + crypto.randomUUID();
      remember({ id, path: intent?.path ?? id + '.md', anchor: { kind: 'table', resource: { id: resource.id, version: resource.version }, entities: [...selected.entities] } });
      setExpanded(true);
    } catch (e: any) { setError(e.message); }
    finally { guard.current = false; setBusy(false); }
  }
  async function send() {
    if (guard.current || !intent) return;
    guard.current = true; setBusy(true); setError('');
    try {
      let current = intent;
      if (!current.input) {
        const chosen = { ...draft.current };
        if (!chosen.ready || chosen.version === null) throw new Error(uiText("Wait for the draft to be confirmed."));
        const doc = await client.call('document.read', { projectId, documentId });
        if (!draft.current.ready || draft.current.version !== chosen.version || doc.version !== chosen.version || !doc.content.trim()) throw new Error(uiText("Write a question and wait for its draft to be confirmed."));
        current = { ...current, input: { projectId, annotationId: current.id, expectedVersion: 0, changeId: current.id, anchor: current.anchor, draft: { documentId, version: chosen.version } } };
        remember(current); // Original identity and exact draft persist before mutation.
      }
      await client.call('annotation.create', current.input);
      const context = await client.call('context.create', { projectId, changeId: current.id, expectedVersion: 0, annotations: [{ annotationId: current.id, version: 1 }] });
      remember({ ...current, contextId: context.contextId }); setExpanded(false);
    } catch (e: any) { setError(e.message ?? uiText("Outcome unknown. Retry keeps the original question identity.")); }
    finally { guard.current = false; setBusy(false); }
  }
  const relevant = threads.filter(t => t.anchor?.kind === 'table' && t.anchor.resource.id === resource.id && t.anchor.resource.version === resource.version && Array.isArray(t.anchor.entities) && t.messages?.[0]?.draft?.source?.kind !== 'inline');
  const facts = (thread: any) => {
    const original = thread.messages[0], replies = thread.messages.filter((m: any) => m.replyTo === original.id);
    const context = contexts.find(c => c.responses?.some((r: any) => r.annotationId === thread.annotationId));
    const answered = replies.some((m: any) => m.author.startsWith('agent:'));
    const status = answered ? uiText("Explicit Agent response") : context?.delivery === 'tool-fetched' && context.fetchedBy?.startsWith('agent:') ? uiText("Fetched by Agent · no linked response yet") : context ? uiText("Prepared · not fetched by Agent") : uiText("Question retained · context not confirmed");
    return { original, replies, context, answered, status };
  };
  const latest = relevant.length ? facts(relevant[relevant.length - 1]) : null;
  const links = (m: any) => m.resources?.map((r: Ref) => <button disabled={!onOpenResource} key={r.id + r.version} onClick={() => onOpenResource?.(r)}>{uiText("Open linked result ·")} {r.version.slice(0, 8)}</button>);
  const region = useId(), drafting = !!intent && !intent.contextId;
  const hasActions = !!(onRoutedQuestion || enabled || latest);
  const actions = hasActions ? <div className="table-question-actions" role="group" aria-label={uiText("Questions about this table version")}>
    {onRoutedQuestion ? <button title={uiText("Ask assigned Agent about selected rows")} onClick={onRoutedQuestion}>{uiText("Ask Agent")}</button> : enabled && <button disabled={busy} title={uiText("Ask about selected rows")} aria-expanded={drafting ? expanded : undefined} aria-controls={drafting && expanded ? region : undefined} onClick={() => { if (drafting) setExpanded(v => !v); else void begin(); }}>{drafting ? uiText("Question draft") : uiText("Ask rows")}</button>}
    {latest && <button className="table-question-toggle" aria-expanded={expanded} aria-controls={expanded ? region : undefined} aria-live="polite" onClick={() => setExpanded(v => !v)}>{relevant.length > 1 ? uiText("{0} questions · {1}", relevant.length, latest.status) : latest.status}</button>}
    {latest && onReview && <button onClick={() => onReview(relevant[relevant.length - 1].annotationId)}>{uiText("Review")}</button>}
    {!expanded && latest?.replies.flatMap(links)}
  </div> : null;
  const hasBody = !!(error || (expanded && intent && !intent.contextId) || (expanded && relevant.length > 0) || (!headerTarget && actions));
  if (!hasBody && !actions) return null;
  return <>
    {headerTarget && actions ? createPortal(actions, headerTarget) : null}
    {hasBody && <section id={region} className="table-question" aria-label={uiText("Questions about this table version")}>
      {!headerTarget && actions}
      {error && <p className="table-question-alert" role="alert"><span>{error}</span><button type="button" aria-label={uiText("Dismiss")} onClick={() => setError('')}>×</button></p>}
    {expanded && intent && !intent.contextId && <div className="table-question-compose">
      <p>{uiText("Question about rows")} {intent.anchor.entities.join(', ')} {uiText("· original table version retained")}</p>
      {intent.input ? <p>{uiText("Submitted draft version")} {intent.input.draft.version} {uiText("retained. Retry sends this exact version.")}</p> : documentId && <div className="table-question-editor"><DocumentEditorView view={{ id: viewId + ':question', props: { title: uiText("Your question") }, bindings: { document: { kind: 'live-document', documentId } } }} projectId={projectId} client={client} active principalId={principalId} documentVersion={documents.find(d => d.id === documentId)?.version} onDraftState={onDraftState} appearance="message" editable contextTarget={null} /></div>}
      <button disabled={busy || !intent.input && !ready} onClick={() => void send()}>{busy ? uiText("Submitting…") : intent.input ? uiText("Retry original question") : uiText("Send question")}</button>
      <span role="status">{intent.input ? uiText("Original submission retained") : ready ? uiText("Draft confirmed in workspace") : uiText("Confirming draft…")}</span>
    </div>}
    {/* Newest first, so the first thread is the one the toggle's status names. */}
    {expanded && [...relevant].reverse().map(thread => {
      const { original, replies, context, answered, status } = facts(thread);
      return <article key={thread.annotationId} className="table-question-thread">
        <p>{original.draft.text}</p><small>{uiText("Rows:")} {thread.anchor.entities.join(', ')}</small>
        <p role="status">{status}</p>
        {!onRoutedQuestion && !answered && <CopyRequest contextId={context?.contextId} prepare={async () => (await client.call('context.create', { projectId, changeId: thread.version === 1 ? thread.annotationId : thread.annotationId + '@' + thread.version, expectedVersion: 0, annotations: [{ annotationId: thread.annotationId, version: thread.version }] })).contextId} />}
        {replies.map((m: any) => <div className="table-question-reply" key={m.id}><strong>{m.author.startsWith('agent:') ? uiText("Agent response") : uiText("Participant response")}</strong><p>{m.draft.text}</p>{links(m)}</div>)}
        <details><summary>{uiText("Original source and reply references")}</summary><p>{thread.anchor.resource.id}@{thread.anchor.resource.version}</p><p>{thread.annotationId} · {original.id}</p><p>{thread.sourceStatus?.state ?? uiText("Source status not observed")}</p></details>
      </article>;
    })}
    </section>}
  </>;
}
