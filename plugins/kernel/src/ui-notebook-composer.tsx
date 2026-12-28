import { uiLocale, uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useShell, type CodeSuggestionItem, type Completions } from './ui-base.js';
import { CodeBox, type CodeBoxHandle } from './ui-code-box.js';
import { Icon } from './ui-icons.js';
import { languageName, type Cell, type Language, type Session, type Checkpoint } from './ui-kernel-read.js';

// Natural-language placeholder for the Notebook composer: calm, clear, and never pretends
// to be pre-filled runnable code.
export function composerPlaceholder(language: Language, canAi: boolean, tight: boolean) {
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
export function buildQuickIntentChips(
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
export function LanguageChip({ language, onLanguage, own }: { language: Language; onLanguage: (language: Language) => void; own?: boolean }) {
  const other: Language = language === 'r' ? 'python' : 'r';
  return <button type="button" className={'nb-lang-switch ' + language} aria-label={uiText("{0}. Switch to {1}", languageName[language], languageName[other])}
    title={uiText("Runs in {0}. Switch to {1}", runsIn(language, own), languageName[other])} onClick={() => onLanguage(other)}>
    {languageName[language]}<Icon name="updown" size={10} stroke={2.2} /></button>;
}

// Dual-mode Notebook composer: write R/Python directly in Code mode, or switch to AI mode to
// describe your intent in natural language and have your configured Agent draft runnable code
// grounded in live session variables and recent cells. Generated code is always reviewable and
// editable before running.
export function Composer({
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
