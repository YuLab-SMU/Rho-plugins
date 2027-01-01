import { uiLocale, uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CodeBox, type CodeBoxHandle } from './ui-code-box.js';
import { Icon } from './ui-icons.js';
import { useShell, type Completions, type KernelOutputs } from './ui-base.js';

type Cell = KernelOutputs['kernel.read']['cells'][number];
type Language = Cell['language'];
const languageName: Record<Language, string> = { r: 'R', python: 'Python' };

export type CodeModalRequest =
  | {
      mode: 'cell';
      cell: Cell;
      authorName: string;
      initialDraft?: string;
      editable: boolean;
    }
  | {
      mode: 'composer';
      language: Language;
      initialDraft: string;
    };

export function CodeWorkbenchModal({
  request,
  projectId,
  notebook,
  onClose,
  onSyncComposerDraft,
  onChangeComposerLanguage,
  onRunCell,
  onRunNew,
  complete,
  onObject,
}: {
  request: CodeModalRequest;
  projectId: string;
  notebook?: string | null;
  onClose: () => void;
  onSyncComposerDraft?: (draft: string) => void;
  onChangeComposerLanguage?: (language: Language) => void;
  onRunCell?: (cell: Cell, code: string) => Promise<string>;
  onRunNew?: (code: string, language: Language) => Promise<string>;
  complete?: (language: Language, notebook?: string) => (line: string) => Promise<Completions | null>;
  onObject?: (language: Language, name: string) => void;
}) {
  const shell = useShell();
  const isCell = request.mode === 'cell';
  const originalCode = isCell ? request.cell.code : '';
  const [language, setLanguage] = useState<Language>(isCell ? request.cell.language : request.language);
  const [draft, setDraft] = useState<string>(isCell ? (request.initialDraft ?? request.cell.code) : request.initialDraft);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState('');
  const [showOutput, setShowOutput] = useState(true);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNote, setAiNote] = useState<{ text: string; by: string } | null>(null);
  const aiInputRef = useRef<HTMLInputElement>(null);
  const aiComposing = useRef(false);
  const boxRef = useRef<CodeBoxHandle>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const codeRef = useRef<HTMLElement>(null);

  const editable = isCell ? request.editable : true;
  const dirty = isCell && draft !== originalCode;
  const lineCount = Math.max(1, draft.replace(/\n+$/, '').split('\n').length);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  // Read-only syntax highlighting when inspecting a settled/non-editable cell (e.g. replay).
  useEffect(() => {
    if (editable || !codeRef.current) return;
    let live = true;
    const text = draft.replace(/\n+$/, '');
    codeRef.current.textContent = text;
    shell.highlight?.(text, language).then(fragment => {
      if (live && fragment && codeRef.current) codeRef.current.replaceChildren(fragment);
    }, () => {});
    return () => { live = false; };
  }, [editable, draft, language, shell.highlight]);

  const closeModal = () => {
    if (sending) return;
    if (!isCell) onSyncComposerDraft?.(draft);
    onClose();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || aiComposing.current) return;
      if (aiOpen && aiInputRef.current && e.target === aiInputRef.current) return;
      e.preventDefault();
      closeModal();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [aiOpen, sending, draft]);

  const handleCopy = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(draft).then(() => {
        setCopied(true);
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 1400);
      }, () => {});
    }
  };

  const handleRun = async (asNew = false) => {
    if (sending || !draft.trim()) return;
    setSending(true);
    setRefusal('');
    const err = isCell && !asNew && onRunCell
      ? await onRunCell(request.cell, draft)
      : onRunNew
        ? await onRunNew(draft, language)
        : '';
    setSending(false);
    if (err) {
      setRefusal(err);
    } else {
      if (!isCell) onSyncComposerDraft?.('');
      onClose();
    }
  };

  const handleMaximize = () => {
    if (!shell.maximizePane) return;
    if (!isCell) onSyncComposerDraft?.(draft);
    shell.maximizePane();
    onClose();
  };

  const handleAiGenerate = async () => {
    const intent = aiPrompt.trim();
    if (!shell.codeAssist || !intent || aiBusy) return;
    setAiBusy(true);
    setRefusal('');
    try {
      const nb = isCell ? request.cell.notebook : notebook ?? undefined;
      const res = await shell.codeAssist({
        projectId,
        mode: 'generate',
        language,
        intent,
        ...(draft.trim() ? { currentCode: draft } : {}),
        ...(nb ? { notebook: nb } : {}),
        locale: uiLocale(),
      });
      if (res.code?.trim()) {
        setDraft(res.code);
        if (!isCell) onSyncComposerDraft?.(res.code);
        setAiNote({ text: res.explanation || intent, by: res.model ? `${res.backendName} · ${res.model}` : res.backendName });
        setAiPrompt('');
        setAiOpen(false);
        requestAnimationFrame(() => boxRef.current?.focus());
      }
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : uiText("The live session could not be reached."));
    } finally {
      setAiBusy(false);
    }
  };

  const cellOutputs = isCell
    ? request.cell.outputs.filter((o): o is Extract<Cell['outputs'][number], { text: string }> => o.kind !== 'plot' && 'text' in o && !!o.text.trim())
    : [];
  const cellVars = isCell ? (request.cell.defined ?? []) : [];
  const hasOutputPreview = isCell && (cellOutputs.length > 0 || cellVars.length > 0 || !!request.cell.problem);
  const titleText = isCell
    ? uiText("{0} cell {1}", languageName[language], request.cell.number)
    : uiText("New {0} cell", languageName[language]);

  const dialog = (
    <div
      className="nb-modal-backdrop"
      role="presentation"
      onMouseDown={e => { if (e.target === e.currentTarget) closeModal(); }}
    >
      <div className="nb-modal" role="dialog" aria-modal="true" aria-label={titleText}>
        <header className="nb-modal-head">
          <div className="nb-modal-title-group">
            <span className={'nb-modal-lang ' + language}>{languageName[language]}</span>
            <h2 className="nb-modal-title">{titleText}</h2>
            {isCell && request.authorName && (
              <span className="nb-modal-meta">{request.authorName}{request.cell.purpose ? ' · ' + request.cell.purpose : ''}</span>
            )}
            {!isCell && onChangeComposerLanguage && (
              <div className="nb-tabs nb-modal-lang-switch" role="group" aria-label={uiText("Language")}>
                {(['r', 'python'] as const).map(l => (
                  <button
                    key={l}
                    type="button"
                    aria-pressed={language === l}
                    onClick={() => { setLanguage(l); onChangeComposerLanguage(l); }}
                  >
                    {languageName[l]}
                  </button>
                ))}
              </div>
            )}
            <span className="nb-modal-lines">
              {lineCount === 1 ? uiText("1 line") : uiText("{0} lines", lineCount)}
            </span>
            {dirty && <span className="nb-modal-dirty">{uiText("Modified")}</span>}
          </div>
          <div className="nb-modal-tools">
            {editable && shell.codeAssist && (
              <button
                type="button"
                className={'nb-tool-btn nb-tool-ai' + (aiOpen ? ' active' : '')}
                aria-pressed={aiOpen}
                title={uiText("Switch to AI natural-language mode")}
                onClick={() => {
                  setAiOpen(v => {
                    const next = !v;
                    if (next) requestAnimationFrame(() => aiInputRef.current?.focus());
                    return next;
                  });
                }}
              >
                <Icon name="spark" size={14} />
                <span>{uiText("AI rewrite")}</span>
              </button>
            )}
            <button
              type="button"
              className={'nb-tool-btn' + (wrap ? ' active' : '')}
              aria-pressed={wrap}
              title={uiText("Toggle word wrap")}
              onClick={() => setWrap(v => !v)}
            >
              <Icon name="wrap" size={14} />
              <span>{uiText("Wrap lines")}</span>
            </button>
            <button
              type="button"
              className={'nb-tool-btn' + (copied ? ' copied' : '')}
              title={uiText("Copy code")}
              onClick={handleCopy}
            >
              <Icon name={copied ? 'check' : 'copy'} size={14} />
              <span>{copied ? uiText("Copied") : uiText("Copy")}</span>
            </button>
            {shell.maximizePane && (
              <button
                type="button"
                className="nb-tool-btn"
                title={shell.paneMaximized ? uiText("Restore layout") : uiText("Maximize Notebook pane")}
                onClick={handleMaximize}
              >
                <Icon name={shell.paneMaximized ? 'shrink' : 'expand'} size={14} />
                <span>{shell.paneMaximized ? uiText("Restore split") : uiText("Maximize pane")}</span>
              </button>
            )}
            <button
              type="button"
              className="nb-tool-btn nb-modal-close"
              aria-label={uiText("Close")}
              title={uiText("Close")}
              onClick={closeModal}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        </header>

        <div className="nb-modal-body">
          {editable && shell.codeAssist && aiOpen && (
            <form
              className="nb-modal-ai-bar"
              onSubmit={e => { e.preventDefault(); void handleAiGenerate(); }}
            >
              <Icon name="spark" size={14} />
              <input
                ref={aiInputRef}
                type="text"
                value={aiPrompt}
                disabled={aiBusy}
                aria-label={uiText("AI rewrite")}
                placeholder={uiText("Describe what to generate or refine in {0}…", languageName[language])}
                onChange={e => setAiPrompt(e.target.value)}
                onCompositionStart={() => { aiComposing.current = true; }}
                onCompositionEnd={() => { aiComposing.current = false; }}
                onKeyDown={e => {
                  if (e.key === 'Escape' && !aiComposing.current) { e.preventDefault(); e.stopPropagation(); setAiOpen(false); }
                }}
              />
              <button type="submit" className="primary nb-ai-go-btn" disabled={aiBusy || !aiPrompt.trim()}>
                <Icon name="spark" size={12} stroke={2} />
                <span>{aiBusy ? uiText("Generating…") : uiText("Generate")}</span>
              </button>
            </form>
          )}
          {aiNote && (
            <div className="nb-ai-banner modal">
              <Icon name="spark" size={13} />
              <strong>{uiText("AI generated")}</strong>
              <span className="nb-ai-banner-by">{aiNote.by}</span>
              <span className="nb-ai-banner-text" title={aiNote.text}>{aiNote.text}</span>
              <button type="button" className="nb-ai-banner-btn" onClick={() => { setAiOpen(true); requestAnimationFrame(() => aiInputRef.current?.focus()); }}>{uiText("Refine with AI")}</button>
              <button type="button" className="nb-ai-banner-x" aria-label={uiText("Dismiss")} onClick={() => setAiNote(null)}>×</button>
            </div>
          )}
          {editable ? (
            <div className="nb-modal-editor-wrap">
              <CodeBox
                handle={boxRef}
                value={draft}
                onChange={text => { setDraft(text); if (!isCell) onSyncComposerDraft?.(text); }}
                language={language}
                label={titleText}
                wrap={wrap}
                lineNumbers
                highlightActiveLine
                focusAt={true}
                onRun={() => void handleRun(false)}
                onCancel={() => { closeModal(); return true; }}
                complete={complete?.(language, isCell ? request.cell.notebook : undefined)}
              />
            </div>
          ) : (
            <div className={'nb-modal-readonly' + (wrap ? ' wrap' : '')}>
              {!wrap && (
                <div className="nb-code-gutter" aria-hidden="true">
                  {Array.from({ length: lineCount }, (_, i) => <span key={i}>{i + 1}</span>)}
                </div>
              )}
              <pre><code ref={codeRef}>{draft.replace(/\n+$/, '')}</code></pre>
            </div>
          )}

          {hasOutputPreview && (
            <section className={'nb-modal-out-panel' + (showOutput ? ' open' : '')}>
              <button
                type="button"
                className="nb-modal-out-toggle"
                aria-expanded={showOutput}
                onClick={() => setShowOutput(v => !v)}
              >
                <Icon name="chevron" size={12} stroke={2} />
                <span>{uiText("Latest output")}</span>
                {cellVars.length > 0 && <small>{cellVars.join(', ')}</small>}
              </button>
              {showOutput && (
                <div className="nb-modal-out-content">
                  {cellOutputs.map((o, i) => (
                    <pre key={i} className={'nb-out ' + o.kind}>{(o.text ?? '').replace(/\n$/, '')}</pre>
                  ))}
                  {isCell && request.cell.problem && (
                    <p className="nb-problem">{request.cell.problem}</p>
                  )}
                  {cellVars.length > 0 && (
                    <div className="nb-modal-vars">
                      <span>{uiText("Made or changed")}</span>
                      {cellVars.map(v => onObject ? (
                        <button key={v} type="button" className="nb-value" onClick={() => { onObject(language, v); onClose(); }}>{v}</button>
                      ) : (
                        <code key={v} className="nb-value">{v}</code>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </div>

        {refusal && <p className="inline-error nb-modal-err" role="alert">{refusal}</p>}

        <footer className="nb-modal-foot">
          <small className="nb-modal-hint">
            {editable ? uiText("Shift+Enter or ⌘/Ctrl+Enter to run · Tab for completions") : titleText}
          </small>
          <div className="nb-modal-actions">
            {editable && dirty && (
              <button
                type="button"
                className="secondary"
                disabled={sending}
                onClick={() => { setDraft(originalCode); setRefusal(''); }}
              >
                {uiText("Reset changes")}
              </button>
            )}
            {editable && isCell && onRunNew && (
              <button
                type="button"
                className="secondary"
                disabled={sending || !draft.trim()}
                onClick={() => void handleRun(true)}
              >
                {uiText("Run as new cell")}
              </button>
            )}
            <button type="button" className="secondary" disabled={sending} onClick={closeModal}>
              {editable ? uiText("Cancel") : uiText("Close")}
            </button>
            {editable && (
              <button
                type="button"
                className="primary"
                disabled={sending || !draft.trim()}
                onClick={() => void handleRun(false)}
              >
                <Icon name="run" size={12} stroke={2} />
                {sending ? uiText("Sending…") : uiText("Run")}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(dialog, document.body);
}
