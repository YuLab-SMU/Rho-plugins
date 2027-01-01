import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
// A Markdown document read as formatted text, from the same buffer every view of the
// document shares: an Agent's edit or the person's typing shows here as it is confirmed.
// A to-do ticks in place, as an edit of its line. Edit (Source where the session may only
// read) switches the view to the Documents editor on that buffer, with controls that write
// the Markdown for bold, italic, headings, lists and to-dos. The renderer and its math fonts
// load the first time a Markdown view shows.
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { DocumentEditorView, useDocumentBuffer } from '@rho-workspace/plugin-documents/ui';
import type { Rendered } from './render.js';
import { formatChange, toggleTask, type FormatCommand } from './format.js';

export interface UiClient { call(method: string, input: any): Promise<any> }
// Services the application offers any view. Each is optional: without it a project link
// stays a link, an image shows its description and code stays plain.
export interface StaleClaimHint {
  id: string;
  text: string;
  quote?: { exact?: string };
  staleFiles: ReadonlyArray<{
    path: string;
    boundResourceUri?: string | null;
    latestResourceUri?: string | null;
  }>;
}
export interface OpenPathOptions {
  page?: number;
}
export interface ShellServices {
  readingPosition?(key: string, top?: number): number;
  openPath?(path: string, options?: OpenPathOptions): void;
  imageUrl?(path: string): Promise<string | null>;
  languageExtensions?(path: string): Promise<any[]>;
  highlight?(code: string, language: string): Promise<DocumentFragment | null>;
  compareStaleClaim?(claim: StaleClaimHint): void;
  openFileHistory?(path: string): void;
}
type Operation = { method: string; state: string; authorized: boolean };
// The part of the Documents editor the formatting controls use.
interface EditorLike {
  state: { doc: { toString(): string }; selection: { main: { from: number; to: number } } };
  dispatch(spec: { changes: { from: number; to: number; insert: string }; selection: { anchor: number; head: number } }): void;
  focus(): void;
}
export interface MarkdownViewProps {
  view: { id: string; props: Record<string, unknown>; bindings: Record<string, unknown> };
  projectId: string;
  snapshot: { catalog: { operations: Operation[] }; documents?: { id: string; version: number; revision: number }[]; limits?: Record<string, unknown> };
  client: UiClient;
  active: boolean;
  principalId?: string;
  contextTarget?: HTMLElement | null;
  headerTarget?: HTMLElement | null;
  shell?: ShellServices;
  onReadSurface?: (page: HTMLElement | null, content: string) => void;
  onSourceEditor?: React.ComponentProps<typeof DocumentEditorView>['onEditor'];
  sourceExtensions?: React.ComponentProps<typeof DocumentEditorView>['extensionsFor'];
}

type Renderer = typeof import('./render.js');
let loading: Promise<Renderer> | null = null;
const loadRenderer = () => loading ??= Promise.all([import('./render.js'), import('katex/dist/katex.min.css')]).then(([module]) => module, error => { loading = null; throw error; });

const styles = `
.rho-md{height:100%;min-width:0;overflow-x:hidden;overflow-y:auto;container-type:inline-size;background:var(--color-surface,#fff);color:var(--color-ink,#202927);scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--color-meta,#7a8580) 55%,transparent) transparent}
.rho-md-page{box-sizing:border-box;width:100%;max-width:740px;margin:0 auto;padding:24px 28px 48px;font:14.5px/1.68 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);overflow-wrap:break-word}
.rho-md-page>:first-child{margin-top:0}
.rho-md-page h1,.rho-md-page h2,.rho-md-page h3,.rho-md-page h4{line-height:1.3;font-weight:650;margin:1.5em 0 .55em;color:var(--color-ink,#202927);overflow-wrap:break-word}
.rho-md-page h1{font-size:1.65em}.rho-md-page h2{font-size:1.3em;padding-bottom:.25em;border-bottom:1px solid var(--color-divider,#edf0ee)}.rho-md-page h3{font-size:1.1em}.rho-md-page h4{font-size:1em}
.rho-md-page p,.rho-md-page ul,.rho-md-page ol,.rho-md-page blockquote,.rho-md-page table,.rho-md-page pre,.rho-md-page figure{margin:0 0 1em}
.rho-md-page ul,.rho-md-page ol{padding-left:1.5em}.rho-md-page li+li{margin-top:.25em}
.rho-md-page .task-list-item{list-style:none;margin-left:-1.4em;padding-left:1.4em;text-indent:-1.4em}.rho-md-page .task-list-item :is(ul,ol,pre,blockquote,table){text-indent:0}.rho-md-page .task-list-item label{display:inline;gap:0;font-weight:inherit}.rho-md-page .task-list-item input{display:inline-block;width:.95em;margin:0 .5em 0 0;padding:0;vertical-align:-1px;text-indent:0;accent-color:var(--color-accent,#1e6b52)}
.rho-md-page a{color:var(--color-accent-strong,#164e3c);text-decoration:underline;text-underline-offset:2px;text-decoration-thickness:1px;overflow-wrap:anywhere}
.rho-md-page a[data-rho-outside]{color:inherit;text-decoration:none;cursor:default}
.rho-md-page blockquote{padding:.15em 1em;border-left:3px solid var(--color-hairline-strong,#bcc8c1);color:var(--color-muted,#596560)}
.rho-md-page code{font:.86em/1.45 var(--font-mono,ui-monospace,Menlo,Consolas,monospace);background:var(--color-well,#f3f5f5);border:1px solid color-mix(in srgb,var(--color-hairline,#e1e6e3) 68%,transparent);padding:.06em .28em;border-radius:4px;overflow-wrap:anywhere}
.rho-md-page pre.rho-md-code{background:var(--color-well,#f3f5f5);border:1px solid var(--color-divider,#edf0ee);border-radius:8px;padding:12px 14px;overflow-x:auto;scrollbar-width:thin}
.rho-md-page pre.rho-md-code code{background:none;border:0;padding:0;font-size:12.5px;white-space:pre;overflow-wrap:normal}
.rho-md-page table{border-collapse:collapse;display:block;overflow-x:auto;max-width:100%;font-size:13px;font-variant-numeric:tabular-nums;scrollbar-width:thin}
.rho-md-page th,.rho-md-page td{border:1px solid var(--color-hairline,#e1e6e3);padding:5px 11px}
.rho-md-page th{background:var(--color-well,#f3f5f5);font-weight:600;color:var(--color-muted,#596560)}
.rho-md-page img{display:block;max-width:100%;height:auto;margin:.25em 0;border-radius:6px}
.rho-md-page img:not([src]){min-height:80px;background:var(--color-well,#f3f5f5)}
.rho-md-image-note{display:inline-block;color:var(--color-muted,#596560);font-size:.9em;border:1px dashed var(--color-hairline-strong,#bcc8c1);border-radius:6px;padding:4px 10px}
.rho-md-page hr{border:0;border-top:1px solid var(--color-divider,#edf0ee);margin:1.8em 0}
.rho-md-page .katex-display{overflow-x:auto;overflow-y:hidden;padding:.25em 0}
.rho-md-nobreak{white-space:nowrap}
.rho-md-note{max-width:740px;margin:0 auto;padding:20px 28px;color:var(--color-muted,#596560);font:13.5px/1.5 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif)}
.rho-md-modes{display:inline-flex;padding:2px;border:1px solid var(--color-hairline,#e1e6e3);border-radius:7px;background:var(--color-well,#f3f5f5);flex:none}
.rho-md-modes button{min-height:22px;border:0;border-radius:5px;background:transparent;font:500 11.5px/1.3 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);color:var(--color-muted,#596560);padding:1px 9px;cursor:pointer;white-space:nowrap}
.rho-md-modes button[aria-pressed=true]{background:var(--color-surface,#fff);color:var(--color-ink,#202927);font-weight:600;box-shadow:0 0 0 1px var(--color-hairline,#e1e6e3),0 1px 2px rgba(20,30,25,.12)}
.rho-md-bar{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-height:36px;padding:4px 10px;border-bottom:1px solid var(--color-divider,#edf0ee);background:var(--color-surface,#fff)}
.rho-md-source{height:100%;min-width:0;overflow:hidden;display:flex;flex-direction:column;min-height:0}.rho-md-source>*{flex:1 1 auto;min-height:0;min-width:0}.rho-md-source>.rho-md-bar,.rho-md-source>.rho-md-note{flex:none}
.rho-md-page .task-list-item input:not(:disabled){cursor:pointer}
.rho-md-tools{display:inline-flex;align-items:center;flex-wrap:wrap;gap:1px}
.rho-md-bar .rho-md-tools{margin-right:auto}
.rho-md-tools button{min-width:26px;min-height:24px;height:24px;border:0;border-radius:5px;background:transparent;color:var(--color-muted,#596560);font:600 12px/1 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);cursor:pointer;padding:0 6px}
.rho-md-tools button:hover{background:var(--color-hover,#eef2ef);color:var(--color-ink,#202927)}
.rho-md-tools button:disabled{opacity:.4;cursor:default}
.rho-md-tools .rho-md-tool-i{font-style:italic;font-family:Georgia,serif}
.rho-md-tools .rho-md-tool-sep{width:1px;height:14px;margin:0 3px;background:var(--color-hairline,#e1e6e3)}
.rho-md-history-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;margin:4px 0 8px;padding:4px 9px;border-radius:6px;border:1px solid var(--color-hairline,#e1e6e3);background:var(--color-well,#f3f5f5);font:450 11.5px/1.4 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);color:var(--color-muted,#596560)}
.rho-md-history-text{flex:1 1 140px;min-width:0;overflow-wrap:anywhere}
.rho-md-history-text strong{color:var(--color-ink,#202927);font-weight:560}
.rho-md-history-actions{display:inline-flex;align-items:center;gap:6px;margin-left:auto;flex:none}
.rho-md-history-btn{border:1px solid var(--color-hairline-strong,#bcc8c1);border-radius:5px;background:var(--color-surface,#fff);color:var(--color-ink,#202927);font:550 11.5px/1.3 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);padding:2px 8px;cursor:pointer;white-space:nowrap}
.rho-md-history-btn:hover{background:var(--color-hover,#eef2ef);border-color:var(--color-accent,#1e6b52);color:var(--color-accent-strong,#164e3c)}
@container (max-width:460px){.rho-md-page{padding:16px 16px 32px;font-size:13.5px;line-height:1.6}.rho-md-page h1{font-size:1.38em}.rho-md-page h2{font-size:1.18em}.rho-md-page h3{font-size:1.05em}.rho-md-page pre.rho-md-code{padding:9px 10px}}
@container (max-width:300px){.rho-md-page{padding:12px 12px 24px;font-size:13px}.rho-md-page h1{font-size:1.25em}.rho-md-page h2{font-size:1.1em}}
@media (max-width:600px){.rho-md-page{padding:18px 16px 36px;font-size:14px}}
`;
let injected = false;
function injectStyles() {
  if (injected || typeof document === 'undefined') return;
  injected = true;
  const style = document.createElement('style'); style.dataset.owner = 'rho-plugins.markdown'; style.textContent = styles; document.head.append(style);
}

const allowed = (ops: Operation[], method: string) => ops.some(o => o.method === method && o.state === 'available' && o.authorized);
const bytes = (text: string) => new TextEncoder().encode(text).length;

// Images and highlighted code arrive after the text; each view keeps the last of each so a
// change elsewhere in the document does not make them flicker.
function useEnhance(page: HTMLElement | null, rendered: Rendered | null, shell?: ShellServices) {
  const images = useRef(new Map<string, string | null>()), code = useRef(new Map<string, DocumentFragment>());
  useEffect(() => {
    if (!page || !rendered) return;
    let live = true;
    for (const img of page.querySelectorAll<HTMLImageElement>('img[data-rho-image]')) {
      const path = img.dataset.rhoImage!, known = images.current.get(path);
      if (known) img.src = known;
      if (!shell?.imageUrl) { img.replaceWith(note(img.alt, uiText("images are not available here"))); continue; }
      shell.imageUrl(path).then(url => {
        if (!live) return;
        images.current.set(path, url);
        if (url) { if (img.src !== url) img.src = url; } else img.replaceWith(note(img.alt || path, uiText("not readable as an image")));
      }, () => { if (live) img.replaceWith(note(img.alt || path, uiText("could not be read"))); });
    }
    for (const pre of page.querySelectorAll<HTMLElement>('pre[data-language]')) {
      const element = pre.firstElementChild as HTMLElement | null, language = pre.dataset.language!;
      if (!element || !shell?.highlight) continue;
      const text = element.textContent ?? '', key = language + '\0' + text, known = code.current.get(key);
      if (known) { element.replaceChildren(known.cloneNode(true)); continue; }
      shell.highlight(text, language).then(fragment => {
        if (!live || !fragment) return;
        code.current.set(key, fragment);
        element.replaceChildren(fragment.cloneNode(true));
      }, () => undefined);
    }
    return () => { live = false; };
  }, [page, rendered, shell]);
}
function note(description: string, why: string) {
  const span = document.createElement('span');
  span.className = 'rho-md-image-note'; span.textContent = (description ? description + ' · ' : '') + why;
  return span;
}

export function MarkdownView(props: MarkdownViewProps) {
  injectStyles();
  const { snapshot, shell } = props, ops = snapshot.catalog.operations;
  const binding = props.view.bindings.document as { documentId?: string } | undefined;
  const doc = snapshot.documents?.find(d => d.id === binding?.documentId);
  const location = JSON.stringify([props.projectId, props.principalId, props.view.id, doc?.id, doc?.revision, doc?.version]);
  const maxUnconfirmedBytes = Math.max(1, Math.min(1024 * 1024, (snapshot.limits?.documents as { maxBufferBytes?: number } | undefined)?.maxBufferBytes ?? 1024 * 1024));
  const { sync, buffer, failure, retry } = useDocumentBuffer({ client: props.client, projectId: props.projectId, documentId: binding?.documentId, documentVersion: doc?.version, principalId: props.principalId, maxUnconfirmedBytes });
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const [renderer, setRenderer] = useState<Renderer | null>(null), [loadFailure, setLoadFailure] = useState('');
  useEffect(() => { let live = true; loadRenderer().then(r => { if (live) setRenderer(r); }, () => { if (live) setLoadFailure(uiText("The Markdown reader could not be loaded. Source shows the text.")); }); return () => { live = false; }; }, []);
  const large = buffer ? bytes(buffer.content) > (renderer?.markdownLimits.maxRenderBytes ?? Infinity) : false;
  const rendered = useMemo(() => renderer && buffer && !large ? renderer.renderMarkdown(buffer.content, buffer.path, undefined, !!props.onReadSurface) : null, [renderer, buffer?.content, buffer?.path, large, props.onReadSurface]);
  const [page, setPage] = useState<HTMLElement | null>(null);
  useEffect(() => { props.onReadSurface?.(page, buffer?.content ?? ''); }, [page, buffer?.content, props.onReadSurface]);
  useEffect(() => {
    const reader = page?.parentElement;
    if (!reader || !props.active || !shell?.readingPosition) return;
    const top = shell.readingPosition(location);
    reader.scrollTop = top;
    const track = () => { if (reader.isConnected && reader.clientHeight) shell.readingPosition?.(location, reader.scrollTop); };
    reader.addEventListener('scroll', track, { passive: true });
    return () => reader.removeEventListener('scroll', track);
  }, [page, props.active, location, shell]);
  const staleClaims = Array.isArray(props.view.props.staleClaims)
    ? (props.view.props.staleClaims as ReadonlyArray<StaleClaimHint>)
    : undefined;
  useEnhance(mode === 'read' ? page : null, rendered, shell);
  useEffect(() => {
    if (mode !== 'read' || !page) return;
    for (const prev of page.querySelectorAll('.rho-md-history-bar')) prev.remove();
    if (!staleClaims?.length) return;
    const stripMd = (s: string) => s
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]/g, '');
    const norm = (s: string) => stripMd(s).replace(/\s+/g, ' ').trim().toLowerCase();
    const blocks = [...page.querySelectorAll<HTMLElement>('p, li, blockquote')].filter(el => !el.closest('.rho-md-history-bar'));
    const isTableFile = (p: string) => /\.(csv|tsv|parquet)$/i.test(p);
    const buildBar = (claim: StaleClaimHint) => {
      const files = [...new Set(claim.staleFiles.map(f => f.path.split('/').at(-1) || f.path))];
      const fileList = files.slice(0, 2).join(', ') + (files.length > 2 ? ` +${files.length - 2}` : '');
      const bar = document.createElement('div');
      bar.className = 'rho-md-history-bar';
      bar.dataset.rhoHistoryClaim = claim.id;
      const text = document.createElement('span');
      text.className = 'rho-md-history-text';
      const strong = document.createElement('strong');
      strong.textContent = uiText("File history");
      text.append(strong, document.createTextNode(fileList ? ` · ${fileList}` : ''));
      bar.append(text);
      const firstPath = claim.staleFiles[0]?.path;
      const hasTable = claim.staleFiles.some(f => isTableFile(f.path));
      const actions = document.createElement('span');
      actions.className = 'rho-md-history-actions';
      if (shell?.compareStaleClaim && (hasTable || !shell?.openFileHistory)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rho-md-history-btn';
        btn.dataset.rhoAction = 'compare';
        btn.textContent = uiText("Compare versions");
        btn.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          shell.compareStaleClaim!(claim);
        });
        actions.append(btn);
      }
      if (firstPath && shell?.openFileHistory) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rho-md-history-btn';
        btn.dataset.rhoAction = 'history';
        btn.textContent = uiText("View history");
        btn.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          shell.openFileHistory!(firstPath);
        });
        actions.append(btn);
      } else if (firstPath && shell?.openPath && !shell?.compareStaleClaim) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rho-md-history-btn';
        btn.textContent = uiText("Open file");
        btn.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          shell.openPath!(firstPath);
        });
        actions.append(btn);
      }
      if (actions.childNodes.length) bar.append(actions);
      return bar;
    };
    const unmatched: StaleClaimHint[] = [];
    for (const claim of staleClaims) {
      const candidates = [claim.text, claim.quote?.exact].map(s => (s ? norm(s) : '')).filter(Boolean);
      if (!candidates.length) { unmatched.push(claim); continue; }
      let best: HTMLElement | null = null;
      let bestLen = Infinity;
      for (const el of blocks) {
        const txt = norm(el.textContent ?? '');
        if (!txt) continue;
        const matched = candidates.some(cand => {
          const probe = cand.slice(0, Math.min(cand.length, 48));
          return txt.includes(cand) || (probe.length >= 14 && txt.includes(probe));
        });
        if (matched && txt.length < bestLen) { best = el; bestLen = txt.length; }
      }
      if (best) {
        best.insertAdjacentElement('afterend', buildBar(claim));
      } else {
        unmatched.push(claim);
      }
    }
    for (const claim of unmatched.reverse()) {
      page.prepend(buildBar(claim));
    }
  }, [mode, page, rendered, staleClaims, shell]);
  const showSource = mode === 'source' || large || !!loadFailure;
  const editable = ['document.edit', 'document.undoOwn', 'document.revert', 'document.change.read'].every(m => allowed(ops, m));
  // A to-do the session may not edit stays shown, not tickable.
  useEffect(() => { page?.querySelectorAll<HTMLInputElement>('input.task-list-item-checkbox').forEach(box => { box.disabled = !editable; }); }, [page, rendered, editable]);
  const editor = useRef<EditorLike | null>(null);
  function format(command: FormatCommand) {
    const cm = editor.current;
    if (!cm) return;
    const { from, to } = cm.state.selection.main, change = formatChange(cm.state.doc.toString(), from, to, command);
    cm.dispatch({ changes: { from: change.from, to: change.to, insert: change.insert }, selection: { anchor: change.anchor, head: change.head } });
    cm.focus();
  }

  function click(event: MouseEvent<HTMLElement>) {
    const box = (event.target as HTMLElement).closest<HTMLInputElement>('input.task-list-item-checkbox');
    if (box) {
      // The text decides what shows: the box follows the buffer once the edit is confirmed.
      event.preventDefault();
      const line = Number(box.closest<HTMLElement>('[data-rho-task-line]')?.dataset.rhoTaskLine);
      const next = buffer && editable && Number.isInteger(line) ? toggleTask(buffer.content, line) : null;
      if (next !== null && sync) sync.local({ text: () => next, composing: () => false, replace: () => undefined });
      return;
    }
    const link = (event.target as HTMLElement).closest('a');
    if (!link) return;
    const path = link.dataset.rhoPath, anchor = link.dataset.rhoAnchor;
    if (anchor !== undefined) {
      event.preventDefault();
      event.currentTarget.querySelector(`[data-rho-heading="${CSS.escape(decodeURIComponent(anchor))}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } else if (path !== undefined || link.hasAttribute('data-rho-outside')) {
      event.preventDefault();
      if (path && shell?.openPath) {
        const rawPage = link.dataset.rhoPage;
        const page = rawPage && /^\d+$/.test(rawPage) ? Number(rawPage) : undefined;
        if (page !== undefined && Number.isSafeInteger(page) && page >= 1) shell.openPath(path, { page });
        else shell.openPath(path);
      }
    }
  }

  const modes = <div className="rho-md-modes" role="group" aria-label={uiText("Show as")}>
    <button aria-pressed={!showSource} disabled={large || !!loadFailure} onClick={() => setMode('read')}>{uiText("Read")}</button>
    <button aria-pressed={showSource} onClick={() => setMode('source')}>{editable ? uiText("Edit") : uiText("Source")}</button>
  </div>;
  const tools: Array<[FormatCommand, string, string] | null> = [['bold', 'B', uiText("Bold")], ['italic', 'I', uiText("Italic")], null, ['h1', 'H1', uiText("Heading 1")], ['h2', 'H2', uiText("Heading 2")], null, ['bullet', '•', uiText("Bulleted list")], ['number', '1.', uiText("Numbered list")], ['task', '☐', uiText("To-do")]];
  const toolbar = editable && <div className="rho-md-tools" data-toolbar-lead="" role="toolbar" aria-label={uiText("Format")}>
    {tools.map((tool, i) => tool ? <button key={tool[0]} className={'rho-md-tool-' + tool[1].toLowerCase()} title={tool[2]} aria-label={tool[2]} onMouseDown={event => event.preventDefault()} onClick={() => format(tool[0])}>{tool[1]}</button> : <span key={'sep' + i} className="rho-md-tool-sep" aria-hidden="true" />)}
  </div>;
  const header = props.headerTarget ? createPortal(<>{showSource && toolbar}{modes}</>, props.headerTarget) : null;
  if (!binding?.documentId) return <p className="rho-md-note">{uiText("This view has no document bound.")}</p>;
  if (showSource) return <div className="rho-md-source">
    {header}{!header && <div className="rho-md-bar">{toolbar}{modes}</div>}
    {large && <p className="rho-md-note">{uiText("This document is larger than")} {Math.round((renderer?.markdownLimits.maxRenderBytes ?? 0) / 1024)} {uiText("KB, so it shows as its source.")}</p>}
    <DocumentEditorView view={props.view} projectId={props.projectId} client={props.client} active={props.active} documentVersion={doc?.version} documentRevision={doc?.revision}
      principalId={props.principalId} contextTarget={props.contextTarget} headerTarget={props.headerTarget} maxUnconfirmedBytes={maxUnconfirmedBytes}
      editable={editable} saveable={allowed(ops, 'document.save')}
      askable={allowed(ops, 'context.create')} extensionsFor={props.sourceExtensions ?? shell?.languageExtensions} onEditor={cm => { editor.current = cm as EditorLike | null; props.onSourceEditor?.(cm); }} />
  </div>;
  return <div className="rho-md" aria-label={buffer ? buffer.path : uiText("Markdown document")}>
    {header ?? <div className="rho-md-bar">{modes}</div>}
    {failure ? <p className="rho-md-note" role="alert">{failure} <button onClick={retry}>{uiText("Try again")}</button></p>
      : !rendered ? <p className="rho-md-note" role="status">{uiText("Reading…")}</p>
      : <article ref={setPage} className="rho-md-page" onClick={click} dangerouslySetInnerHTML={{ __html: rendered.html }} />}
  </div>;
}
