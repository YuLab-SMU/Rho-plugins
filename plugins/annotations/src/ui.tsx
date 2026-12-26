import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
// Optional contextual entry. Documents owns the live question buffer and undo;
// Agent owns submission/delivery, and Annotations owns the immutable message.
import { useCallback, useEffect, useRef, useState } from 'react';
import { DocumentEditorView } from '@rho-workspace/plugin-documents/ui';
import { feedbackComposerPropsSchema } from './contract.js';
export { TableQuestion } from './ui-table-question.js';
interface Client { call(method: string, input: any): Promise<any> }
interface Props {
  view: { id: string; props: Record<string, any>; bindings: Record<string, any> };
  projectId: string; client: Client; active: boolean; principalId?: string;
  configuration: { compositionId: string; taskId: string; taskVersion: number; targetBindingId: string | null; draftDocumentId: string; relatedDocumentId: string | null };
  documentVersion?: number; observationCursor: number;
}
const query = { after: 0, cursor: null, limit: 100, maxBytes: 16384 };
const styles = `.rho-feedback{padding:16px 20px 18px;background:var(--color-surface,#fff);color:var(--color-ink,#202927);font-size:13px;line-height:19px;overflow-wrap:anywhere}.rho-feedback h3{font-size:13px;font-weight:600;margin:0 0 9px}.rho-feedback p{margin:8px 0}.rho-feedback button{font:inherit;font-size:12px;min-height:28px;border:1px solid var(--color-control-border,#cbd3ce);background:var(--color-surface,#fff);border-radius:6px;padding:3px 10px;color:inherit;cursor:pointer}.rho-feedback button:hover:not(:disabled){background:var(--color-hover,#eef2ef)}.rho-feedback button:disabled{opacity:.55;cursor:default}.rho-feedback-editor{height:160px;border:1px solid var(--color-control-border,#cbd3ce);border-radius:8px;overflow:hidden;background:var(--color-surface,#fff);margin:9px 0}.rho-feedback-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.rho-feedback-trail{padding:12px 0;margin:12px 0 0;border-top:1px solid var(--color-divider,#edf0ee)}.rho-feedback-trail li{margin:7px 0}.rho-feedback-reply{white-space:pre-wrap;padding:12px 0;border-top:1px solid var(--color-divider,#edf0ee)}.rho-feedback details{font-size:12px;color:var(--color-muted,#596560)}.rho-feedback .feedback-primary{background:var(--color-accent,#1e6b52);color:white;border-color:var(--color-accent,#1e6b52)}.rho-feedback .feedback-primary:hover:not(:disabled){background:var(--color-accent-hover,#17553f)}`;
export function FeedbackComposer({ view, projectId, client, active, principalId, configuration, documentVersion, observationCursor }: Props) {
  const storageKey = ['rho-feedback', projectId, configuration.taskId, view.props.sourceSelectionScope.id, principalId].join(':');
  const [intent, setIntent] = useState<any>(() => { try { return JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'); } catch { return null; } });
  const [anchor, setAnchor] = useState<any>(intent?.anchor ?? null), [status, setStatus] = useState<any>(null), [thread, setThread] = useState<any>(null);
  const [failure, setFailure] = useState(''), [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ documentId: string; version: number | null; ready: boolean }>({ documentId: configuration.draftDocumentId, version: null, ready: false });
  const draftState = useRef(draft);
  const onDraftState = useCallback((next: typeof draft) => { draftState.current = next; setDraft(next); }, []);
  const heading = useRef<HTMLHeadingElement>(null), readGeneration = useRef(0);
  useEffect(() => { heading.current?.focus(); }, []);
  const readStatus = useCallback(async (input: any) => {
    const generation = ++readGeneration.current;
    const value = await client.call('feedback.status', { projectId, taskId: input.taskId, submissionId: input.submissionId, query });
    const currentThread = value.submission.annotation ? await client.call('annotation.read', { projectId, annotationId: value.submission.annotation.annotationId }) : null;
    if (generation === readGeneration.current) { setStatus(value); setThread(currentThread?.version === value.snapshot.annotationVersion ? currentThread : null); }
    return value;
  }, [client, projectId]);
  useEffect(() => {
    let stopped = false;
    if (intent) { void readStatus(intent).catch(error => { if (!stopped && error?.error?.kind !== 'not_found') setFailure(uiText("The original delivery status could not be read. Your question and identity are kept.")); }); return () => { stopped = true; }; }
    if (anchor) return;
    void client.call('interaction.selection.read', { projectId, scope: view.props.sourceSelectionScope }).then(value => {
      if (!stopped) setAnchor(value.selection?.resource ? { kind: 'table', resource: value.selection.resource, entities: value.selection.entities } : null);
    }, () => { if (!stopped) setFailure(uiText("The selected rows could not be confirmed. Your draft is kept.")); });
    return () => { stopped = true; };
  }, [client, projectId, view.props.sourceSelectionScope.id, intent?.submissionId, observationCursor, readStatus]);
  async function submit() {
    setBusy(true); setFailure('');
    try {
      let input = intent;
      if (!input) {
        const selectedDraft = draftState.current;
        if (!selectedDraft.ready || selectedDraft.version === null || !anchor) throw new Error(uiText("Wait for the draft and selected rows to be confirmed."));
        const current = await client.call('document.read', { projectId, documentId: selectedDraft.documentId });
        if (!draftState.current.ready || draftState.current.version !== selectedDraft.version || current.version !== selectedDraft.version || !current.content.trim()) throw new Error(uiText("Write a question and wait for its current draft to be confirmed."));
        input = { projectId, taskId: configuration.taskId, compositionId: configuration.compositionId, submissionId: 'question:' + crypto.randomUUID(), draft: { documentId: selectedDraft.documentId, version: selectedDraft.version }, anchor, relatedDocumentId: configuration.relatedDocumentId, routeExpectation: { taskVersion: configuration.taskVersion, targetBindingId: configuration.targetBindingId } };
        if (new TextEncoder().encode(JSON.stringify(input)).length > 16384) throw new Error(uiText("This selection exceeds the 16 KiB browser intent limit. Your draft is kept; select fewer rows."));
        sessionStorage.setItem(storageKey, JSON.stringify(input)); setIntent(input);
      }
      await client.call('feedback.submit', input);
      await readStatus(input);
    } catch (error: any) { setFailure(error?.message ?? uiText("The original question could not be confirmed. Retrying keeps its original identity.")); }
    finally { setBusy(false); }
  }
  const submission = status?.submission;
  const facts = status ? [
    submission.stages.annotation === 'committed' ? uiText("Question submitted with its original source") : uiText("Original question still needs confirmation"),
    status.queue.transport === 'unknown' ? uiText("Delivery outcome unknown; original identity retained") : status.queue.inboxReceipt?.emission === 'attempt-recorded' ? uiText("Emission attempt recorded; emission is unconfirmed") : status.queue.inboxReceipt?.emission === 'emitted' ? uiText("Hook context emitted; consumption is not acknowledged") : status.queue.transport === 'accepted' ? uiText("Accepted by the original session inbox") : uiText("Waiting for the original business session"),
    status.fetches.some((r: any) => r.observation === 'client-tool-returned') ? uiText("Claude Code tool returned the feedback") : status.fetches.some((r: any) => r.observation === 'owner-served') ? uiText("Rho served the feedback; client return is not confirmed") : uiText("Feedback has not been fetched"),
    status.responses.some((r: any) => r.fromAssignedBusiness) ? uiText("Linked response from the original Agent") : status.snapshot.annotationVersion === null ? uiText("Reply owner is unavailable") : uiText("No linked response from the original Agent yet"),
  ] : [];
  const originalMessageId = submission?.annotation?.messageId;
  const replies = thread?.messages.filter((message: any) => message.replyTo === originalMessageId) ?? [];
  const editorView = { id: view.id + ':draft', props: { title: uiText("Question draft") }, bindings: { document: { kind: 'live-document', documentId: configuration.draftDocumentId } } };
  return <section className="rho-feedback" aria-label={uiText("Ask Claude Code")}>
    <style>{styles}</style>
    <h3 ref={heading} tabIndex={-1}>{uiText("Your question")}</h3>
    <p>{anchor?.entities?.join(', ') ?? uiText("Select rows in the table to ask about them.")}</p>
    {anchor && <details><summary>{uiText("Source reference")}</summary><p>{anchor.resource.id}@{anchor.resource.version}</p></details>}
    <div className="rho-feedback-editor"><DocumentEditorView view={editorView} projectId={projectId} client={client} active={active} principalId={principalId} documentVersion={documentVersion} appearance="message" onDraftState={onDraftState} contextTarget={null} editable /></div>
    <div className="rho-feedback-actions">
      <button className="feedback-primary" disabled={busy || !intent && (!draft.ready || !anchor)} onClick={() => { if (intent && status?.submission.stages.queue === 'queued') void readStatus(intent).catch(() => setFailure(uiText("The original status is unavailable; your question is kept."))); else void submit(); }}>{busy ? uiText("Submitting…") : intent && status?.submission.stages.queue === 'queued' ? uiText("Refresh status") : intent ? uiText("Retry original question") : uiText("Send question")}</button>
      {intent && <button disabled={busy} onClick={() => { readGeneration.current++; sessionStorage.removeItem(storageKey); setIntent(null); setAnchor(null); setStatus(null); setThread(null); setFailure(''); }}>{uiText("New question")}</button>}
      <span role="status">{draft.ready ? uiText("Draft saved in workspace") : uiText("Confirming draft…")}</span>
    </div>
    {failure && <p role="alert">{failure}</p>}
    {status && <div className="rho-feedback-trail"><h3>{uiText("Where your question is")}</h3><ol>{facts.map(f => <li key={f}>{f}</li>)}</ol>{status.next && <p>{uiText("Additional delivery history is retained by the owner.")}</p>}
      {submission.reason && <p role="status">{uiText("Question retained:")} {submission.reason}{uiText(". Retry uses its original source and target.")}</p>}
    </div>}
    {replies.map((reply: any) => <div key={reply.id} className="rho-feedback-reply"><h3>{status.responses.find((r: any) => r.messageId === reply.id)?.fromAssignedBusiness ? uiText("Agent response") : uiText("Participant response")}</h3><p>{reply.draft.text}</p></div>)}
  </section>;
}
export const feedbackEntry = { component: 'rho.feedback', componentVersion: '0.2.0', owner: 'rho-plugins.annotations', package: '@rho-workspace/plugin-annotations', propsSchema: feedbackComposerPropsSchema, bindings: { draft: 'document' as const }, requiredOperations: ['feedback.submit', 'feedback.status', 'interaction.selection.read', 'annotation.read', 'document.read', 'document.edit', 'document.undoOwn', 'document.revert', 'document.history', 'document.change.read'], selection: ['table-entities' as const] };

export { ReviewPanel } from './ui-review.js';
export * from './projection.js';
