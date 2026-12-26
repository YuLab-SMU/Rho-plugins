import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useState, type ReactNode } from 'react';
import { DocumentEditorView } from '@rho-workspace/plugin-documents/ui';
type Ref = { id: string; version: string };
interface Client {
  call(method: string, input: any): Promise<any>;
}
interface Props {
  client: Client;
  projectId: string;
  principalId?: string;
  threads: any[];
  resources: any[];
  conversations: any[];
  contexts?: any[];
  annotationId?: string;
  initialAnchor?: any;
  onOpenResource?: (ref: Ref) => void;
  onGraphResource?: (ref: Ref) => void;
  // The host can show other project files. They never become reply evidence here.
  renderRelated?: (thread: any, ask?: (ref: Ref) => void) => ReactNode;
  renderCodeChanges?: (annotationId: string) => any;
  renderComparison?: (left: Ref, right: Ref) => any;
  onSent?: (id: string) => void;
  renderText?: (text: string) => any;
  onExport?: (annotationId: string) => void;
  emptyResults?: ReactNode;
  canAsk?: boolean;
}
export const reviewLimits = { results: 12, versions: 128 };
const versionKey = (ref: Ref) => JSON.stringify([ref.id, ref.version]);
export function ReviewPanel(props: Props) {
  return (
    <ProjectReview key={props.projectId + ':' + props.principalId} {...props} />
  );
}
function ProjectReview({
  client,
  projectId,
  principalId,
  threads,
  resources,
  conversations,
  contexts = [],
  annotationId,
  initialAnchor,
  onOpenResource,
  onGraphResource,
  renderRelated,
  renderCodeChanges,
  renderComparison,
  onSent,
  renderText,
  onExport,
  emptyResults,
  canAsk = true
}: Props) {
  const [chosen, setChosen] = useState(
      annotationId ||
        sessionStorage.getItem(
          'rho.review.selected:' + projectId + ':' + principalId
        ) ||
        threads.at(-1)?.annotationId ||
        ''
    ),
    [loaded, setThread] = useState<any>(null),
    [picking, setPicking] = useState(false),
    [retargeting, setRetargeting] = useState(false),
    [switching, setSwitching] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [draft, setDraft] = useState<any>(null),
    [draftState, setDraftState] = useState({
      version: null as number | null,
      ready: false
    }),
    [anchor, setAnchor] = useState<any>(null),
    [resultQuery, setResultQuery] = useState(''),
    [compose, setCompose] = useState(false),
    [opening, setOpening] = useState(false);
  const [target, setTarget] = useState(
      () =>
        sessionStorage.getItem(
          'rho.review.target:' + projectId + ':' + principalId
        ) ?? ''
    ),
    [compare, setCompare] = useState<[Ref, Ref] | null>(null);
  const key = 'rho.review.intent:' + projectId + ':' + principalId;
  const [pending, setPending] = useState<any>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? 'null');
    } catch {
      return null;
    }
  });
  const remember = (value: any) => {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
    setPending(value);
  };
  const thread = loaded?.annotationId === chosen ? loaded : null;
  useEffect(() => {
    if (annotationId) setChosen(annotationId);
  }, [annotationId]);
  useEffect(() => {
    if (threads.length && !compose && !annotationId &&
        !threads.some(t => t.annotationId === chosen) && loaded?.annotationId !== chosen)
      setChosen(threads.at(-1).annotationId);
  }, [chosen, threads, compose, annotationId]);
  useEffect(() => {
    if (chosen)
      sessionStorage.setItem(
        'rho.review.selected:' + projectId + ':' + principalId,
        chosen
      );
  }, [chosen]);
  useEffect(() => {
    let current = true;
    if (chosen) void client.call('annotation.read', { projectId, annotationId: chosen }).then(
      (t) => { if (current) setThread((old: any) =>
        old?.annotationId === chosen && old.version > t.version ? old : t); },
      (e) => { if (current) setError(e.message); }
    );
    return () => { current = false; };
  }, [chosen, threads.find((t) => t.annotationId === chosen)?.version]);
  useEffect(() => {
    setCompare(null);
  }, [chosen]);
  const exact = new Map(resources.map((r) => [versionKey(r), r]));
  const name = (ref: Ref) => {
    const r = exact.get(versionKey(ref));
    return (
      r?.provenance?.originalPath ??
      r?.provenance?.restoredFrom?.path ??
      r?.path ??
      (uiText("Result") + " ") + ref.version.slice(0, 8)
    );
  };
  useEffect(() => {
    if (!initialAnchor || !canAsk || pending) return;
    setAnchor(initialAnchor);
    if (compose) return;
    setOpening(true);
    void openDraft('question')
      .then(() => setCompose(true))
      .catch((e) => setError(e.message))
      .finally(() => setOpening(false));
  }, [initialAnchor, canAsk]);
  async function openDraft(prefix: string) {
    const d = await client.call('document.open', {
      projectId,
      path: prefix + '-' + crypto.randomUUID() + '.md'
    });
    setDraft(d);
    setDraftState({ version: null, ready: false });
    return d;
  }
  const pathOf = (t: any) => {
    const ref = t.anchor?.resource;
    if (ref && exact.has(versionKey(ref))) return name(ref);
    return t.anchor?.path || t.source?.path || (ref ? name(ref) : '');
  };
  const subjectLine = (t: any) => {
    const entities = t?.anchor?.kind === 'table' && t.anchor.entities;
    if (entities?.length)
      return entities.slice(0, 3).join(', ') + (entities.length > 3 ? '…' : '');
    return (t && pathOf(t).split('/').at(-1)) || uiText("Review results");
  };
  // Lead with recent files and keep the current target in the bounded picker.
  const latest = (() => {
    const byName = new Map<string, { resource: any; digests: Set<string> }>();
    for (const r of resources) {
      const key = name(r), seen = byName.get(key);
      byName.delete(key);
      byName.set(key, { resource: r, digests: (seen?.digests ?? new Set<string>()).add(r.version) });
    }
    return [...byName.values()].reverse()
      .map(({ resource, digests }) => ({ resource, earlier: digests.size - 1 }));
  })();
  const term = resultQuery.trim().toLowerCase();
  const matches = term ? latest.filter(({ resource: r }) =>
    [name(r), r.kind, r.version].some(value => value?.toLowerCase().includes(term))
  ) : latest;
  const subject: Ref | undefined = compose ? anchor?.resource : undefined;
  const selected = (r: Ref) => subject?.id === r.id && subject.version === r.version;
  const selectedFile = (r: Ref) => !!subject && (selected(r) || name(subject) === name(r));
  // Deduplicate identical path+version entries so repeated registrations never crowd the picker.
  const dedupedResources = (() => {
    const seen = new Set<string>();
    const out: any[] = [];
    for (let i = resources.length - 1; i >= 0; i--) {
      const r = resources[i];
      const k = name(r) + '@' + r.version;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
    }
    return out;
  })();
  const versions = dedupedResources.slice(0, reviewLimits.versions);
  if (subject && !versions.some(r => name(r) === name(subject) && r.version === subject.version)) {
    versions.unshift(subject);
  }
  const subjectVersions = subject
    ? dedupedResources.filter(r => name(r) === name(subject))
    : [];
  async function newQuestion(ref: Ref) {
    if (!canAsk || opening || busy || pending || selected(ref)) return;
    setError('');
    setOpening(true);
    try {
      // Choosing a different result while writing changes the question's
      // destination. Keep the same editor, draft version and undo history.
      if (!compose || !draft) await openDraft('question');
      setAnchor({
        kind: 'resource',
        resource: { id: ref.id, version: ref.version }
      });
      setCompose(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setOpening(false);
    }
  }
  async function perform(input: any) {
    setBusy(true);
    setError('');
    remember(input);
    try {
      if (input.kind === 'question') {
        const t = await client.call('annotation.create', input.body);
        setPicking(false);
        setRetargeting(false);
        setChosen(t.annotationId);
        setThread(t);
        setCompose(false);
        setDraft(null);
      }
      if (input.kind === 'decision') {
        const t = await client.call('annotation.decide', input.body);
        setThread(t);
        setDraft(null);
      }
      if (input.kind === 'send') {
        const c = await client.call('context.create', input.context);
        const body = {
          projectId,
          changeId: input.changeId,
          text: input.text,
          contexts: [c.contextId]
        };
        if (input.target === 'copy') {
          await navigator.clipboard.writeText(
            'Read context ' +
              c.contextId +
              ' in Rho, answer its original question with annotation.reply, and link exact result resource versions.'
          );
          setError(
            uiText("Copied request. It has not been sent to the external Agent.")
          );
        } else {
          const sent = await client.call(
            input.target === 'new' ? 'conversation.start' : 'conversation.send',
            input.target === 'new'
              ? body
              : { ...body, conversationId: input.target }
          );
          const conversationId=sent.conversation.conversationId;
          setTarget(conversationId);
          sessionStorage.setItem('rho.review.target:'+projectId+':'+principalId,conversationId);
          onSent?.(conversationId);
        }
      }
      remember(null);
    } catch (e: any) {
      setError(
        e.message ?? uiText("Outcome unknown. Retry keeps the original identity.")
      );
      if (e.error?.kind) remember(null);
    } finally {
      setBusy(false);
    }
  }
  async function ask() {
    if (!canAsk || !draft || !draftState.ready || !draftState.version) return;
    await perform({
      kind: 'question',
      body: {
        projectId,
        annotationId: 'q-' + crypto.randomUUID(),
        expectedVersion: 0,
        changeId: 'ask-' + crypto.randomUUID(),
        anchor,
        draft: { documentId: draft.id, version: draftState.version }
      }
    });
  }
  const delivery = contexts
    .filter((c) =>
      c.annotations?.some((a: any) => a.annotationId === thread?.annotationId)
    )
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .at(-1);
  const agentReplies = thread?.messages.filter(
    (m: any) => m.replyTo && m.author.startsWith('agent:')
  ) ?? [];
  const reply = agentReplies.filter((m: any) => m.resources?.length).at(-1);
  const lastDecision =
    reply &&
    thread.decisions
      ?.filter(
        (d: any) =>
          d.targetMessageId === reply.id &&
          JSON.stringify(d.resources) === JSON.stringify(reply.resources)
      )
      .at(-1);
  async function decide(status: string) {
    if (!reply) return;
    await perform({
      kind: 'decision',
      body: {
        projectId,
        annotationId: thread.annotationId,
        expectedVersion: thread.version,
        changeId: 'decision-' + crypto.randomUUID(),
        targetMessageId: reply.id,
        resources: reply.resources,
        status,
        ...(lastDecision ? { supersedes: lastDecision.id } : {}),
        ...(!compose && draft && draftState.ready && draftState.version
          ? { draft: { documentId: draft.id, version: draftState.version } }
          : {})
      }
    });
  }
  async function send() {
    if (!thread || !target) return;
    const id = 'review-' + crypto.randomUUID();
    await perform({
      kind: 'send',
      target,
      changeId: id,
      text: 'Please review and answer the frozen question and human decisions in the attached Rho context. Preserve existing human edits and link any new results.',
      context: {
        projectId,
        changeId: id,
        expectedVersion: 0,
        annotations: [
          { annotationId: thread.annotationId, version: thread.version }
        ]
      }
    });
  }
  const draftView = draft && (
    <div
      className="review-draft"
      inert={draftState.version === null}
      aria-busy={draftState.version === null}
    >
      <DocumentEditorView
        view={{
          id: 'review-draft',
          props: {
            title: compose ? uiText("Your question") : uiText("Reason for this decision")
          },
          bindings: {
            document: { kind: 'live-document', documentId: draft.id }
          }
        }}
        projectId={projectId}
        client={client}
        active
        principalId={principalId}
        documentVersion={draft.version}
        onDraftState={setDraftState}
        appearance="message"
        editable
        contextTarget={null}
      />
    </div>
  );
  const choosing = compose || picking || !threads.length;
  const showResults = picking || retargeting || !threads.length;
  const writing = opening || busy || !!pending || !!draft;
  return (
    <section className="rho-review" aria-label={uiText("Result review")}>
      <header>
        <div className="review-title">
          <small>{uiText("Result review")}</small>
          <h1>{choosing ? (canAsk ? uiText("New question") : uiText("Review results")) : subjectLine(thread)}</h1>
        </div>
        <div className="review-tools">
          {threads.length > 1 && !choosing && <button disabled={writing}
            aria-expanded={switching} onClick={() => setSwitching(!switching)}>
            {threads.length} {uiText("questions")}
          </button>}
          {canAsk && threads.length > 0 && !compose && <button disabled={writing}
            onClick={() => { setSwitching(false); setPicking(!picking); }}>
            {picking ? uiText("Back to question") : uiText("New question")}
          </button>}
        </div>
      </header>
      {error && !compose && <p className="review-alert" role="alert">{error}</p>}
      {pending && (
        <p>
          {uiText("Original")} {pending.kind} {uiText("retained.")}{' '}
          <button disabled={busy} onClick={() => void perform(pending)}>
            {uiText("Retry original")} {pending.kind}
          </button>
        </p>
      )}
      {switching && !choosing && threads.length > 1 && (
        <section className="review-threads" aria-label={uiText("Your questions")}>
          <h2>{uiText("Your questions")}</h2>
          <ul>
            {[...threads].reverse().map((t) => (
              <li key={t.annotationId}>
                <button
                  className="review-thread" disabled={writing}
                  aria-pressed={chosen === t.annotationId}
                  onClick={() => {
                    setSwitching(false);
                    setChosen(t.annotationId);
                    setDraft(null);
                    setCompose(false);
                  }}
                >
                  <span>{t.messages[0]?.draft.text.slice(0, 160)}</span>
                  <small>
                    {pathOf(t)}
                    {t.decisions?.length
                      ? ' · ' + t.decisions.length + (t.decisions.length === 1 ? (" " + uiText("decision")) : (" " + uiText("decisions")))
                      : ''}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="review-compose">
      {(showResults || !canAsk) && <section className="review-results" aria-label={uiText("Kept results")}>
        {!canAsk ? (
          <p role="status">
            {uiText("New questions are unavailable. This project needs the Annotations\n            plugin and permission to edit drafts and keep questions.")}
          </p>
        ) : (
          <>
            <h2>{compose ? uiText("Result for this question") : uiText("Ask about a result")}</h2>
            {latest.length ? (
              <>
              <div className="review-search">
                <input type="search" aria-label={uiText("Find a result")} placeholder={uiText("Search by path, type or latest version")}
                  value={resultQuery} onChange={event => setResultQuery(event.target.value)} />
                <small role="status">{matches.length === 0 ? uiText("No matches") :
                  matches.length > reviewLimits.results ? (uiText("Latest") + " ") + reviewLimits.results + (" " + uiText("of") + " ") + matches.length :
                  matches.length + (matches.length === 1 ? (" " + uiText("result")) : (" " + uiText("results")))}</small>
              </div>
              <ul>
                {matches.slice(0, reviewLimits.results).map(({ resource: r, earlier }) => (
                  <li key={r.id + r.version}>
                    <button className="review-result"
                      aria-pressed={selectedFile(r)}
                      disabled={opening || busy || !!pending}
                      onClick={() => void newQuestion(r)}
                    >
                      <span className="review-path">
                        <strong>{name(r).split('/').at(-1)}</strong>
                        {name(r).includes('/') && <small>{name(r).slice(0, name(r).lastIndexOf('/'))}</small>}
                      </span>
                      <small>
                        {selectedFile(r) && (uiText("Selected ·") + " ")}{r.kind}
                        {earlier ? ' · ' + earlier + (earlier === 1 ? (" " + uiText("earlier version")) : (" " + uiText("earlier versions"))) : ''}
                      </small>
                      <code title={selectedFile(r) && subject ? subject.version : r.version}>
                        {(selectedFile(r) && subject ? subject.version : r.version).slice(0, 8)}
                      </code>
                    </button>
                  </li>
                ))}
              </ul>
              </>
            ) : (
              emptyResults ?? <p>{uiText("No version is available for review yet. A question needs a saved result and its exact version.")}</p>
            )}
            {resources.length > 0 && (
              <label className="review-version">
                {uiText("Result version")}{' '}
                <select
                  aria-label={uiText("Choose an exact result version")}
                  disabled={opening || busy || !!pending}
                  value={subject ? versionKey(versions.find(r => name(r) === name(subject) && r.version === subject.version) ?? subject) : ''}
                  onChange={(e) => {
                    const r = versions.find((r) => versionKey(r) === e.target.value);
                    if (r) void newQuestion(r);
                  }}
                >
                  <option value="" disabled>{uiText("Choose a version")}</option>
                  {versions.map((r) => (
                    <option key={versionKey(r)} value={versionKey(r)}>
                      {name(r)} · {r.version.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {dedupedResources.length > reviewLimits.versions && (
              <small>{uiText("Showing")} {reviewLimits.versions} {uiText("unique versions. Older versions may be omitted.")}</small>
            )}
          </>
        )}
      </section>}
      {compose && (
        <section className="review-writing">
          <h2>{uiText("Your question")}</h2>
          {subject && (
            <div className="review-subject" role="status">
              <span><strong>{name(subject)}</strong> {uiText("· Version")} <code>{subject.version.slice(0, 8)}</code></span>
              {subjectVersions.length > 1 && (
                <label className="review-inline-version">
                  <span>{uiText("Version")}</span>
                  <select
                    aria-label={(uiText("Choose version of") + " ") + name(subject)}
                    disabled={opening || busy || !!pending}
                    value={versionKey(subjectVersions.find(r => r.version === subject.version) ?? subject)}
                    onChange={(e) => {
                      const picked = subjectVersions.find(r => versionKey(r) === e.target.value);
                      if (picked) void newQuestion(picked);
                    }}
                  >
                    {subjectVersions.map((r, idx) => (
                      <option key={versionKey(r)} value={versionKey(r)}>
                        {idx === 0 ? uiText("Latest") : uiText("Earlier #{0}", subjectVersions.length - idx)} · {r.version.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
          {!picking && threads.length > 0 && <button disabled={opening || busy || !!pending}
            aria-expanded={retargeting} onClick={() => setRetargeting(!retargeting)}>
            {retargeting ? uiText("Hide results") : uiText("Change result")}
          </button>}
          <p className="review-delivery">{uiText("Keep this question in the project. You can send it to an Agent afterwards.")}</p>
          {draftView}
          {error && <p className="review-alert" role="alert">{error}</p>}
          <button className="review-submit"
            disabled={!canAsk || opening || busy || !!pending || !draftState.ready}
            onClick={() => void ask()}
          >
            {uiText("Keep question")}
          </button>
          <button disabled={opening || busy || !!pending} onClick={() => { setPicking(false); setRetargeting(false); setCompose(false); setDraft(null); }}>{uiText("Cancel")}</button>
        </section>
      )}
      </div>
      {thread && !choosing && (
        <div className="review-body">
          <article className="review-question">
            <h2>{uiText("The question")}</h2>
            <small className="review-subject">{thread.anchor.resource
              ? <>{pathOf(thread)} · <code>{thread.anchor.resource.version.slice(0, 8)}</code>
                {onOpenResource && exact.has(versionKey(thread.anchor.resource)) &&
                  <button onClick={() => onOpenResource(thread.anchor.resource)}>{uiText("Open original")}</button>}
              </>
              : <>{uiText("Original")} {thread.anchor.kind} {uiText("version retained")}</>}</small>
            {renderText ? renderText(thread.messages[0].draft.text)
              : <p style={{ whiteSpace: 'pre-wrap' }}>{thread.messages[0].draft.text}</p>}
          </article>
          {renderRelated && <aside className="review-related">
            {renderRelated(thread, canAsk && !writing ? (r) => void newQuestion(r) : undefined)}
          </aside>}
          <div className="review-rest">
          {thread.messages.slice(1).map((m: any) => (
            <article key={m.id} className="review-reply">
              <h2>{m.author.startsWith('agent:') ? uiText("Agent reply") : uiText("Reply")}</h2>
              {m.author.startsWith('agent:') && !m.resources?.length && (
                <small className="reply-unlinked">{uiText("No file versions linked to this reply")}</small>
              )}
              {renderText ? (
                renderText(m.draft.text)
              ) : (
                <p style={{ whiteSpace: 'pre-wrap' }}>{m.draft.text}</p>
              )}
              <ul>
                {m.resources?.map((r: Ref) => (
                  <li key={r.id + r.version}>
                    <button onClick={() => onOpenResource?.(r)}>
                      {name(r)}
                    </button>{' '}
                    <small>{uiText("version")} {r.version.slice(0, 8)}</small>
                    {onGraphResource && (
                      <button onClick={() => onGraphResource(r)}>
                        {uiText("View in Graph")}
                      </button>
                    )}
                    {thread.anchor.kind === 'table' &&
                      resources.some(
                        (x) => x.id === r.id && x.kind === 'table'
                      ) && (
                        <button
                          onClick={() =>
                            setCompare([thread.anchor.resource, r])
                          }
                        >
                          {uiText("Compare with the original")}
                        </button>
                      )}
                  </li>
                ))}
              </ul>
            </article>
          ))}
          {compare && renderComparison?.(...compare)}
          <section className="review-decision">
            <h2>{uiText("Your decision")}</h2>
            {!reply ? (
              <p>
                {agentReplies.length
                  ? uiText("No result versions are linked to an Agent reply. Ask the Agent to link the files before you decide.")
                  : uiText("You can decide once an Agent replies with specific result versions.")}
              </p>
            ) : (
              <>
                <p>
                  {uiText("This decision covers only")} {reply.resources.map((r: Ref) =>
                    name(r).split('/').at(-1) + ' · ' + r.version.slice(0, 8)).join(', ')}{uiText(".\n                  New versions need their own decision.")}
                </p>
                <button
                  disabled={busy || !!pending}
                  onClick={() => void decide('accepted')}
                >
                  {uiText("Accept these versions")}
                </button>{' '}
                <button
                  disabled={writing}
                  onClick={() => {
                    setCompose(false);
                    setOpening(true);
                    void openDraft('review-reason').catch((e) =>
                      setError(e.message)
                    ).finally(() => setOpening(false));
                  }}
                >
                  {uiText("Write a reason")}
                </button>
                {draft && !compose && (
                  <>
                    {draftView}
                    <button disabled={busy || !!pending} onClick={() => setDraft(null)}>{uiText("Cancel reason")}</button>
                    <button
                      disabled={busy || !draftState.ready || !!pending}
                      onClick={() => void decide('needs-changes')}
                    >
                      {uiText("Record needs changes")}
                    </button>
                  </>
                )}
                {lastDecision && (
                  <button
                    disabled={busy || !!pending}
                    onClick={() => void decide('withdrawn')}
                  >
                    {uiText("Withdraw decision")}
                  </button>
                )}
              </>
            )}
            {thread.decisions?.map((d: any) => (
              <article key={d.id} className="review-history">
                <strong>
                  {d.status === 'accepted'
                    ? uiText("Accepted")
                    : d.status === 'needs-changes'
                      ? uiText("Needs changes")
                      : uiText("Decision withdrawn")}
                </strong>
                <p>{d.reason}</p>
                <small>
                  {d.at} ·{' '}
                  {d.resources
                    .map((r: Ref) => r.version.slice(0, 8))
                    .join(', ')}
                  {d.supersedes ? (" " + uiText("· corrects a previous decision")) : ''}
                </small>
              </article>
            ))}
            <p className="review-decision-note">{uiText("Recording a decision does not send a message or change files.")}</p>
          </section>
          <section>
            <h2>{uiText("Continue with an Agent")}</h2>
            <p role="status">
              {delivery?.responses?.some(
                (r: any) =>
                  r.annotationId === thread.annotationId &&
                  r.state === 'explicit-linked-response'
              )
                ? uiText("Explicit Agent reply recorded for the sent context.")
                : delivery?.delivery === 'tool-fetched'
                  ? uiText("The Agent read the frozen context. No explicit reply is recorded for it yet.")
                  : delivery
                    ? uiText("Frozen context prepared. No Agent read of this context is recorded yet.")
                    : agentReplies.length
                      ? uiText("An Agent replied to this question. No frozen context is recorded for it.")
                      : thread.reads?.some((read: any) => read.principal.startsWith('agent:'))
                        ? uiText("An Agent read this question. No frozen context is recorded for it.")
                        : uiText("This review has not been sent to an Agent.")}
            </p>
            <label>
              {uiText("Send to")}{' '}
              <select
                aria-label={uiText("Review target Agent")} disabled={busy || !!pending}
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value);
                  sessionStorage.setItem(
                    'rho.review.target:' + projectId + ':' + principalId,
                    e.target.value
                  );
                }}
              >
                <option value="">{uiText("Choose a conversation")}</option>
                {conversations.map((c) => (
                  <option key={c.conversationId} value={c.conversationId}>
                    {c.title}
                    {c.state === 'running' ? (" " + uiText("· answering")) : ''}
                  </option>
                ))}
                <option value="new">
                  {uiText("New conversation with the selected Agent")}
                </option>
                <option value="copy">{uiText("External Agent · copy request")}</option>
              </select>
            </label>
            <button
              disabled={!target || busy || !!pending}
              onClick={() => void send()}
            >
              {target === 'copy' ? uiText("Copy request") : uiText("Ask Agent to respond")}
            </button>
          </section>
          {onExport && (
            <button onClick={() => onExport(thread.annotationId)}>
              {uiText("Export evidence…")}
            </button>
          )}
          {renderCodeChanges && <details>
            <summary>{uiText("Code observations")}</summary>
            {renderCodeChanges(thread.annotationId)}
          </details>}
          <details>
            <summary>{uiText("Versions and source details")}</summary>
            <dl className="review-record">
              <dt>{uiText("Question")}</dt><dd>{thread.messages[0].at}</dd>
              {thread.anchor.resource && <>
                <dt>{uiText("Original")}</dt><dd>{pathOf(thread)} · {thread.anchor.resource.version.slice(0, 12)}</dd>
              </>}
              {agentReplies.length > 0 && <>
                <dt>{uiText("Latest Agent reply")}</dt><dd>{agentReplies.at(-1).at}</dd>
              </>}
            </dl>
            <details>
              <summary>{uiText("Raw record")}</summary>
              <pre>{JSON.stringify({
                annotationId: thread.annotationId,
                version: thread.version,
                anchor: thread.anchor,
                sourceStatus: thread.sourceStatus
              }, null, 2)}</pre>
            </details>
          </details>
          </div>
        </div>
      )}
      {!thread && !choosing && threads.length > 0 && !error && (
        <p role="status">{uiText("Opening question…")}</p>
      )}
    </section>
  );
}
