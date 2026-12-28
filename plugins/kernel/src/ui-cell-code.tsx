import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useShell } from './ui-base.js';
import { Icon } from './ui-icons.js';
import { languageName, notebookViewLimits, type Language } from './ui-kernel-read.js';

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
