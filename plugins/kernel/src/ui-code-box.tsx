import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type RefObject } from 'react';
import { useShell, type CodeBox as PageBox, type Completions } from './ui-base.js';

type Language = 'r' | 'python';
// What the notebook asks of the box code is written in: the keyboard, at a point of the page when
// the person pressed there, and its place in view.
export interface CodeBoxHandle { focus(at?: { x: number; y: number }): void; scrollIntoView(): void }

// The page's highlighting drawn under a plain text box, in its font, wrapping and scroll, with the
// box's own letters clear. What is typed shows at once in plain ink and takes its colours when
// they are ready.
function Inked({ code, language, box }: { code: string; language: Language; box: RefObject<HTMLTextAreaElement | null> }) {
  const text = useRef<HTMLElement>(null), ink = useRef<HTMLPreElement>(null), { highlight } = useShell();
  useLayoutEffect(() => {
    let live = true;
    // A last line break is a line in the box; here it takes one more to be drawn as one.
    if (text.current) text.current.textContent = code + '\n';
    highlight?.(code, language).then(fragment => { if (live && fragment && text.current) text.current.replaceChildren(fragment, '\n'); }, () => {});
    return () => { live = false; };
  }, [code, language, highlight]);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const follow = () => { if (ink.current) { ink.current.scrollTop = element.scrollTop; ink.current.scrollLeft = element.scrollLeft; } };
    follow(); element.addEventListener('scroll', follow, { passive: true });
    return () => element.removeEventListener('scroll', follow);
  });
  return <pre className="nb-ink" ref={ink} aria-hidden="true"><code ref={text} /></pre>;
}

// The box a cell's code is written in. Where the page that shows the notebook has an editor
// (`codeBox`), it is that editor: the language's colours, matching brackets, indentation, undo and
// the names the live session offers as they are typed. Elsewhere, and if that editor cannot be
// made, it is a plain text box with the page's highlighting under it. Shift+Enter, or Enter with
// Ctrl or Cmd, runs what is written; Escape leaves it where the notebook gives a way to.
export function CodeBox({ handle, value, onChange, language, label, placeholder, wrap, lineNumbers, highlightActiveLine, lines, onRun, onCancel, onEnter, onHistory, onClear, complete, onReady, focusAt }: {
  handle?: Ref<CodeBoxHandle>; value: string; onChange: (text: string) => void; language: Language; label: string; placeholder?: string; wrap?: boolean; lineNumbers?: boolean; highlightActiveLine?: boolean; lines?: number;
  onRun?: () => void; onCancel?: () => boolean | void;
  onEnter?: (value: string, cursor: number) => boolean;
  onHistory?: (direction: 'up' | 'down', value: string, cursor: number) => boolean;
  onClear?: () => void;
  complete?: (line: string) => Promise<Completions | null>;
  // Told once the box can be typed in; focusAt takes the keyboard then, at that point of the page.
  onReady?: () => void; focusAt?: { x: number; y: number } | true;
}) {
  const shell = useShell(), editor = shell.codeBox;
  const host = useRef<HTMLDivElement>(null), box = useRef<PageBox | null>(null), area = useRef<HTMLTextAreaElement>(null);
  const [ready, setReady] = useState(false), [plain, setPlain] = useState(!editor);
  // What the editor calls is read when it calls, so the editor is made once.
  const now = useRef({ onChange, onRun, onCancel, onEnter, onHistory, onClear, complete, onReady });
  now.current = { onChange, onRun, onCancel, onEnter, onHistory, onClear, complete, onReady };
  const written = useRef(value), wanted = useRef<{ x: number; y: number } | true | null>(focusAt ?? null);
  useImperativeHandle(handle, () => ({
    focus(at) { if (box.current) box.current.focus(at); else if (area.current) area.current.focus(); else wanted.current = at ?? true; },
    scrollIntoView() { (host.current ?? area.current)?.scrollIntoView({ block: 'nearest' }); },
  }), []);
  useEffect(() => {
    if (!editor || plain || !host.current) return;
    let gone = false, made: PageBox | null = null;
    editor(host.current, { language, value: written.current, label, placeholder, wrap: !!wrap, lineNumbers: !!lineNumbers, highlightActiveLine: !!highlightActiveLine,
      onChange: text => { written.current = text; now.current.onChange(text); },
      onRun: () => now.current.onRun?.(),
      ...(onCancel ? { onCancel: () => now.current.onCancel?.() } : {}),
      ...(onEnter ? { onEnter: (text, cursor) => !!now.current.onEnter?.(text, cursor) } : {}),
      ...(onHistory ? { onHistory: (dir, text, cursor) => !!now.current.onHistory?.(dir, text, cursor) } : {}),
      ...(onClear ? { onClear: () => now.current.onClear?.() } : {}),
      complete: line => now.current.complete?.(line) ?? Promise.resolve(null),
    }).then(b => {
      if (gone) { b.destroy(); return; }
      made = b; box.current = b; setReady(true);
      now.current.onReady?.();
      // The keyboard is taken once the box stands where it will be read: a point of the page
      // names a place in the code only then.
      requestAnimationFrame(() => { if (!gone && wanted.current) { b.focus(wanted.current === true ? undefined : wanted.current); wanted.current = null; } });
    }, () => { if (!gone) setPlain(true); });
    return () => { gone = true; made?.destroy(); box.current = null; setReady(false); };
  }, [editor, plain]);
  // The language, its example, wrap mode and the box's name follow the notebook.
  useEffect(() => { box.current?.update({ language, label, placeholder, wrap: !!wrap }); }, [ready, language, label, placeholder, wrap]);
  // Text set from outside (the box cleared after a run, code another view put here) replaces
  // what is written; what the person types is already there.
  useEffect(() => { if (box.current && value !== written.current) box.current.setValue(value); written.current = value; }, [ready, value]);
  useEffect(() => { if (!plain) return; if (wanted.current) { area.current?.focus(); wanted.current = null; } now.current.onReady?.(); }, [plain]);
  const composing = useRef(false), endedFrame = useRef(false), clearFrame = useRef<number | null>(null);
  const blockedEvent = useRef<Event | null>(null);
  const cancelClear = () => {
    if (clearFrame.current === null) return;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(clearFrame.current);
    else clearTimeout(clearFrame.current);
    clearFrame.current = null;
  };
  useEffect(() => cancelClear, []);
  if (!plain) return <div className={'nb-editor cm' + (wrap ? ' wrap' : '')} ref={host} />;
  return <div className={'nb-editor' + (shell.highlight ? ' inked' : '') + (wrap ? ' wrap' : '')}>
    {shell.highlight && <Inked code={value} language={language} box={area} />}
    <textarea ref={area} rows={Math.max(1, lines ?? value.split('\n').length)} value={value} spellCheck={false} autoComplete="off" autoCapitalize="off" wrap={wrap ? 'soft' : 'off'}
      aria-label={label} placeholder={placeholder}
      onChange={event => { written.current = event.target.value; onChange(event.target.value); }}
      onCompositionStart={() => { cancelClear(); composing.current = true; endedFrame.current = false; }}
      onCompositionEnd={() => {
        composing.current = false; endedFrame.current = true; cancelClear();
        const clear = () => { endedFrame.current = false; clearFrame.current = null; };
        clearFrame.current = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(clear) : (setTimeout(clear, 0) as unknown as number);
      }}
      onBlur={() => { cancelClear(); composing.current = false; endedFrame.current = false; }}
      onKeyDown={event => {
        const native = event.nativeEvent as Event;
        const imeBlocked = native === blockedEvent.current
          || composing.current
          || event.nativeEvent.isComposing
          || event.nativeEvent.keyCode === 229
          || (endedFrame.current && (event.key === 'Enter' || event.key === 'Escape'));
        if (imeBlocked) {
          if (endedFrame.current && (event.key === 'Enter' || event.key === 'Escape')) {
            endedFrame.current = false;
            cancelClear();
            blockedEvent.current = native;
          }
          if (event.key === 'Escape') event.stopPropagation();
          return;
        }
        const el = event.currentTarget;
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onRun?.(); }
        else if (event.key === 'Enter' && !event.shiftKey && !event.altKey && onEnter) {
          if (onEnter(el.value, el.selectionStart)) event.preventDefault();
        }
        else if (event.key === 'Enter' && event.shiftKey && !onEnter) { event.preventDefault(); onRun?.(); }
        else if (event.key === 'ArrowUp' && onHistory && el.selectionStart === el.selectionEnd && onHistory('up', el.value, el.selectionStart)) event.preventDefault();
        else if (event.key === 'ArrowDown' && onHistory && el.selectionStart === el.selectionEnd && onHistory('down', el.value, el.selectionStart)) event.preventDefault();
        else if (event.key.toLowerCase() === 'l' && event.ctrlKey && !event.metaKey && onClear) { event.preventDefault(); onClear(); }
        else if (event.key === 'Escape' && onCancel) { event.preventDefault(); onCancel(); }
      }} />
  </div>;
}
