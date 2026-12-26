import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
// An HTML document shown as the page it makes, from the same buffer every view of the document
// shares: a report, a widget or a page an Agent wrote shows here as it is confirmed. The page
// runs in a sandbox of its own, in a frame the application serves for this: its scripts run,
// it cannot reach Rho or anything on the web, and it takes from the project only the styles,
// scripts, images and fonts it names, which the view reads and puts into the page. A link to a
// project file opens it in Rho. Edit (Source where the session may only read) switches the view
// to the Documents editor on that buffer.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DocumentEditorView, useDocumentBuffer } from '@rho-workspace/plugin-documents/ui';
import { buildPanelThemeCss, cssReferences, dataUrl, htmlLimits, htmlVisualProbeScript, isRhoPanelPath, linkGuard, mediaType, onTheWeb, panelThemeBridgeScript, panelThemeTokens, projectPath } from './page.js';

export interface UiClient { call(method: string, input: any): Promise<any> }
// Services the application offers any view. Without pageFrame the document shows as its
// source; without fileBytes the page shows without the project files it names.
export interface ShellServices {
  readingPosition?(key: string, top?: number): number;
  openPath?(path: string): void;
  languageExtensions?(path: string): Promise<any[]>;
  // The current bytes of a project file, or null when it cannot be read here.
  fileBytes?(path: string, maxBytes: number): Promise<Uint8Array | null>;
  // The URL of the application's frame document: sandboxed, with no network, it answers
  // { type: 'rho-html-ready' } and then shows the page { type: 'rho-html-page', html } sent to it.
  // One-way reports from a sandboxed panel. A view cannot send a message,
  // invoke operations or gain access to any additional resources.
  panelSelection?(selection: unknown): void;
  pageFrame?: string;
}
type Operation = { method: string; state: string; authorized: boolean };
export interface HtmlViewProps {
  view: { id: string; props: Record<string, unknown>; bindings: Record<string, unknown> };
  projectId: string;
  snapshot: { catalog: { operations: Operation[] }; documents?: { id: string; version: number; revision: number }[]; limits?: Record<string, unknown> };
  client: UiClient;
  active: boolean;
  principalId?: string;
  contextTarget?: HTMLElement | null;
  headerTarget?: HTMLElement | null;
  shell?: ShellServices;
}

const styles = `
.rho-html{height:100%;display:flex;flex-direction:column;min-height:0;background:var(--color-surface,#fff)}
.rho-html-frame{flex:1 1 auto;width:100%;min-height:0;border:0;background:#fff;color-scheme:light}
.rho-html-frame.panel{background:var(--color-surface,#fff);color-scheme:inherit}
.rho-html-note{margin:0;padding:5px 12px;border-bottom:1px solid var(--color-divider,#edf0ee);background:var(--color-well,#f3f5f5);color:var(--color-muted,#596560);font:12px/1.45 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif)}
.rho-html-wait{padding:20px 28px;color:var(--color-muted,#596560);font:13.5px/1.5 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif)}
.rho-html-modes{display:inline-flex;padding:2px;border:0;border-radius:7px;background:var(--color-well,#f3f5f5)}
.rho-html-modes button{min-height:22px;border:0;border-radius:5px;background:transparent;font:500 11.5px/1.3 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);color:var(--color-muted,#596560);padding:1px 9px;cursor:pointer}
.rho-html-modes button[aria-pressed=true]{background:var(--color-surface,#fff);color:var(--color-ink,#202927);font-weight:600;box-shadow:0 1px 2px rgba(20,30,25,.1)}
.rho-html-modes button:disabled{opacity:.45;cursor:default}
.rho-html-bar{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-height:36px;padding:4px 10px;border-bottom:1px solid var(--color-divider,#edf0ee);background:var(--color-surface,#fff)}
.rho-html-source{height:100%;display:flex;flex-direction:column;min-height:0}.rho-html-source>*{flex:1 1 auto;min-height:0}.rho-html-source>.rho-html-bar,.rho-html-source>.rho-html-note{flex:none}
`;
let injected = false;
function injectStyles() {
  if (injected || typeof document === 'undefined') return;
  injected = true;
  const style = document.createElement('style'); style.dataset.owner = 'rho-plugins.html'; style.textContent = styles; document.head.append(style);
}
const allowed = (ops: Operation[], method: string) => ops.some(o => o.method === method && o.state === 'available' && o.authorized);
const bytes = (text: string) => new TextEncoder().encode(text).length;

export interface HostThemeSnapshot { scheme: 'light' | 'dark'; vars: Record<string, string> }
function readHostTheme(): HostThemeSnapshot {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return { scheme: 'light', vars: {} };
  const root = document.documentElement;
  const computed = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const name of panelThemeTokens) {
    const value = computed.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  const scheme: 'light' | 'dark' = root.dataset.theme === 'dark' || root.classList.contains('dark') || computed.colorScheme.includes('dark') ? 'dark' : 'light';
  return { scheme, vars };
}

export interface Prepared { html: string; web: number; unread: string[]; probeToken: string }
// The page with the project files it names put into it: stylesheets and scripts as their text,
// images, media, icons and the fonts and images a stylesheet names as data. A file on the web
// is left out and counted; one that cannot be read, or past the limits, is named.
export async function preparePage(text: string, path: string, read?: ShellServices['fileBytes'], panel = false, hostTheme?: HostThemeSnapshot): Promise<Prepared> {
  const doc = new DOMParser().parseFromString(text, 'text/html');
  let files = 0, total = 0, web = 0;
  const unread = new Set<string>(), known = new Map<string, Promise<Uint8Array | null>>();
  const bytesOf = (target: string) => {
    let pending = known.get(target);
    if (!pending) {
      const turn = files++;
      pending = (async () => {
        if (!read || turn >= htmlLimits.maxFiles) return null;
        const data = await read(target, htmlLimits.maxFileBytes).catch(() => null);
        if (!data || data.length > htmlLimits.maxFileBytes || total + data.length > htmlLimits.maxTotalBytes) return null;
        total += data.length;
        return data;
      })();
      known.set(target, pending);
    }
    return pending;
  };
  async function resolve(base: string, ref: string, as: 'url' | 'text') {
    if (onTheWeb(ref)) { web++; return null; }
    const target = projectPath(base, ref);
    if (!target) return null;
    const data = await bytesOf(target);
    if (!data) { unread.add(target); return null; }
    return as === 'text' ? new TextDecoder().decode(data) : dataUrl(data, mediaType(target));
  }
  async function css(text: string, base: string) {
    let out = text;
    for (const ref of cssReferences(text)) { const url = await resolve(base, ref, 'url'); if (url) out = out.split(ref).join(url); }
    return out;
  }
  doc.querySelectorAll('base').forEach(base => base.remove());
  await Promise.all([
    ...[...doc.querySelectorAll('link[rel~="stylesheet" i][href]')].map(async link => {
      const ref = link.getAttribute('href')!, target = projectPath(path, ref), text = await resolve(path, ref, 'text');
      if (text === null || !target) return;
      const style = doc.createElement('style');
      style.textContent = await css(text, target);
      if (link.hasAttribute('media')) style.setAttribute('media', link.getAttribute('media')!);
      link.replaceWith(style);
    }),
    ...[...doc.querySelectorAll('script[src]')].map(async script => {
      const text = await resolve(path, script.getAttribute('src')!, 'text');
      if (text === null) return;
      script.removeAttribute('src');
      script.textContent = text.replace(/<\/script/gi, '<\\/script');
    }),
    ...([['img[src], source[src], video[src], audio[src], track[src], input[type="image" i][src]', 'src'], ['video[poster]', 'poster'], ['link[rel~="icon" i][href]', 'href']] as const).flatMap(([selector, attribute]) =>
      [...doc.querySelectorAll(selector)].map(async element => {
        const url = await resolve(path, element.getAttribute(attribute)!, 'url');
        if (url) { element.setAttribute(attribute, url); element.removeAttribute('srcset'); }
      })),
    ...[...doc.querySelectorAll('style')].map(async style => { style.textContent = await css(style.textContent ?? '', path); }),
    ...[...doc.querySelectorAll('[style*="url(" i]')].map(async element => { element.setAttribute('style', await css(element.getAttribute('style')!, path)); }),
  ]);
  const probeToken = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Math.random().toString(36).slice(2);
  const guard = doc.createElement('script');
  // A sandboxed report cannot use storage or reach the parent DOM. Only exchange its
  // vertical offset with the frame that loaded this render, never page text or links.
  const scrollBridge = `(function(){
    const token=${JSON.stringify(probeToken)};
    addEventListener('load',function(){
      addEventListener('scroll',function(){parent.postMessage({type:'rho-html-offset',token,top:scrollY},'*')},{passive:true});
      parent.postMessage({type:'rho-html-mounted',token},'*');
    },{once:true});
    addEventListener('message',function(e){
      if(e.source===parent&&e.data?.type==='rho-html-restore'&&e.data.token===token&&Number.isFinite(e.data.top))
        scrollTo({top:e.data.top,behavior:'instant'});
    });
  })();`;
  // Install before project scripts. Keep the sending port in this closure.
  // A load or synthetic click must never attach items to the person's draft.
  const selectionBridge = panel ? `(function(){
    const channel = new MessageChannel();
    const publish = channel.port1.postMessage.bind(channel.port1);
    parent.postMessage({type:'rho-panel-ready',token:${JSON.stringify(probeToken)}},'*',[channel.port2]);
    let gesture = false;
    function begin(event) {
      if (!event.isTrusted) return;
      gesture = true;
      setTimeout(function(){ gesture = false; }, 0);
    }
    for (const name of ['input','change','click','keydown']) addEventListener(name, begin, true);
    window.rho = { select(items, filter) {
      if (!gesture) return;
      if (!Array.isArray(items) || items.length > 64 || items.some(s => typeof s !== 'string' || s.length > 320)
          || (filter !== undefined && (typeof filter !== 'string' || filter.length > 240))) publish(null);
      else publish({items,filter});
    }};
  })();` : '';
  const themedPanel = panel || isRhoPanelPath(path);
  const themeBridge = themedPanel ? panelThemeBridgeScript(probeToken) : '';
  guard.textContent = selectionBridge + linkGuard + scrollBridge + themeBridge + htmlVisualProbeScript(probeToken);
  doc.head.prepend(guard);
  if (themedPanel) {
    const snapshot = hostTheme ?? readHostTheme();
    doc.documentElement.dataset.rhoTheme = snapshot.scheme;
    const themeStyle = doc.createElement('style');
    themeStyle.id = 'rho-host-theme';
    themeStyle.textContent = buildPanelThemeCss(snapshot.vars, snapshot.scheme);
    doc.head.prepend(themeStyle);
  }
  return { html: (doc.doctype ? '<!DOCTYPE html>\n' : '') + doc.documentElement.outerHTML, web, unread: [...unread], probeToken };
}

export function HtmlView(props: HtmlViewProps) {
  injectStyles();
  const { snapshot, shell } = props, ops = snapshot.catalog.operations;
  const binding = props.view.bindings.document as { documentId?: string } | undefined;
  const doc = snapshot.documents?.find(d => d.id === binding?.documentId);
  // A newly opened document can reach the snapshot after the frame has
  // connected. Updating the scroll key must not close its one-shot port.
  const location = useRef('');
  location.current = JSON.stringify([props.projectId, props.principalId, props.view.id, doc?.id, doc?.revision, doc?.version]);
  const maxUnconfirmedBytes = Math.max(1, Math.min(1024 * 1024, (snapshot.limits?.documents as { maxBufferBytes?: number } | undefined)?.maxBufferBytes ?? 1024 * 1024));
  const { buffer, failure, retry } = useDocumentBuffer({ client: props.client, projectId: props.projectId, documentId: binding?.documentId, documentVersion: doc?.version, principalId: props.principalId, maxUnconfirmedBytes });
  const [mode, setMode] = useState<'read' | 'source'>('read');
  const large = buffer ? bytes(buffer.content) > htmlLimits.maxRenderBytes : false;
  const framed = !!shell?.pageFrame;
  const showSource = mode === 'source' || large || !framed;
  const isPanel = !!shell?.panelSelection || isRhoPanelPath(buffer?.path ?? '');
  // The page is made again as the text changes, a moment after the last change.
  const [page, setPage] = useState<{ key: number; prepared: Prepared } | null>(null), [problem, setProblem] = useState('');
  const made = useRef(0);
  useEffect(() => {
    if (!buffer || showSource) return;
    let live = true;
    const timer = setTimeout(() => preparePage(buffer.content, buffer.path, shell?.fileBytes, !!shell?.panelSelection, isPanel ? readHostTheme() : undefined).then(
      prepared => { if (live) { setPage({ key: ++made.current, prepared }); setProblem(''); } },
      error => { if (live) setProblem(error instanceof Error ? error.message : uiText("The page could not be made.")); }), made.current ? 400 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [buffer?.content, buffer?.path, showSource, shell, isPanel]);
  // The frame asks for the page once it is ready; a link it hands back opens a project file.
  const frame = useRef<HTMLIFrameElement>(null), [outside, setOutside] = useState(''), [frameReady, setFrameReady] = useState(false);
  useEffect(() => {
    let loaded = false;
    let selection: MessagePort | undefined;
    let readyTimer: number | null = null;
    setFrameReady(false);
    const visualProbes = new Map<string, (report: unknown) => void>();
    const registerHost = (window as unknown as {
      __rhoRegisterVisualFrameProbe?: (el: HTMLIFrameElement | null, fn: (timeoutMs: number) => Promise<unknown>) => () => void;
    }).__rhoRegisterVisualFrameProbe;
    const unregister = registerHost && page ? registerHost(frame.current, (timeoutMs: number) => new Promise(resolve => {
      if (!frame.current?.contentWindow || !loaded) { resolve({ state: 'unbridged' }); return; }
      const probeId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Math.random().toString(36).slice(2);
      const timer = window.setTimeout(() => { visualProbes.delete(probeId); resolve({ state: 'timeout' }); }, timeoutMs);
      visualProbes.set(probeId, report => { window.clearTimeout(timer); resolve(report); });
      frame.current.contentWindow.postMessage({ type: 'rho-visual-probe', token: page.prepared.probeToken, probeId }, '*');
    })) : undefined;
    function message(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow || typeof event.data !== 'object' || !event.data) return;
      if (event.data.type === 'rho-html-ready' && page) {
        loaded = true;
        frame.current.contentWindow!.postMessage({ type: 'rho-html-page', html: page.prepared.html }, '*');
        if (readyTimer !== null) window.clearTimeout(readyTimer);
        readyTimer = window.setTimeout(() => { readyTimer = null; setFrameReady(true); }, 60);
        return;
      }
      if (page && loaded && shell?.panelSelection && event.data.type === 'rho-panel-ready'
          && event.origin === 'null' && event.data.token === page.prepared.probeToken && !selection && event.ports[0]) {
        const source = event.source;
        selection = event.ports[0];
        selection.onmessage = message => {
          const current = frame.current;
          if (current && current.contentWindow === source && current.getClientRects().length) shell.panelSelection?.(message.data);
        };
        return;
      }
      if (page && event.data.token === page.prepared.probeToken) {
        if (event.data.type === 'rho-html-offset' && shell?.readingPosition) { shell.readingPosition(location.current, event.data.top); return; }
        if (event.data.type === 'rho-html-mounted') {
          if (shell?.readingPosition) {
            const top = shell.readingPosition(location.current);
            if (top) frame.current.contentWindow?.postMessage({ type: 'rho-html-restore', token: page.prepared.probeToken, top }, '*');
          }
          if (isPanel) {
            const next = readHostTheme();
            frame.current.contentWindow?.postMessage({
              type: 'rho-html-theme',
              token: page.prepared.probeToken,
              scheme: next.scheme,
              css: buildPanelThemeCss(next.vars, next.scheme),
            }, '*');
          }
          return;
        }
      }
      if (event.data.type === 'rho-visual-report' && page && event.data.token === page.prepared.probeToken && typeof event.data.probeId === 'string') {
        const done = visualProbes.get(event.data.probeId);
        if (done) { visualProbes.delete(event.data.probeId); done(event.data.report ?? { state: 'ok' }); }
        return;
      }
      if (event.data.type === 'rho-html-link' && typeof event.data.href === 'string' && buffer) {
        const target = projectPath(buffer.path, event.data.href);
        if (target && shell?.openPath) { setOutside(''); shell.openPath(target); }
        else setOutside(event.data.href.slice(0, 200));
      }
    }
    window.addEventListener('message', message);
    let themeObserver: MutationObserver | null = null;
    if (isPanel && page && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      themeObserver = new MutationObserver(() => {
        if (!loaded || !frame.current?.contentWindow) return;
        const next = readHostTheme();
        frame.current.contentWindow.postMessage({
          type: 'rho-html-theme',
          token: page.prepared.probeToken,
          scheme: next.scheme,
          css: buildPanelThemeCss(next.vars, next.scheme),
        }, '*');
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    }
    return () => {
      themeObserver?.disconnect();
      if (selection) { selection.close(); shell?.panelSelection?.({ items: [] }); }
      if (readyTimer !== null) window.clearTimeout(readyTimer);
      unregister?.();
      visualProbes.clear();
      window.removeEventListener('message', message);
    };
  }, [page, buffer?.path, shell, showSource, isPanel]);

  const editable = ['document.edit', 'document.undoOwn', 'document.revert', 'document.change.read'].every(m => allowed(ops, m));
  const modes = <div className="rho-html-modes" role="group" aria-label={uiText("Show as")}>
    <button aria-pressed={!showSource} disabled={large || !framed} onClick={() => setMode('read')}>{uiText("Page")}</button>
    <button aria-pressed={showSource} onClick={() => setMode('source')}>{editable ? uiText("Edit") : uiText("Source")}</button>
  </div>;
  const header = props.headerTarget ? createPortal(modes, props.headerTarget) : null;
  if (!binding?.documentId) return <p className="rho-html-wait">{uiText("This view has no document bound.")}</p>;
  if (showSource) return <div className="rho-html-source">
    {header}{!header && <div className="rho-html-bar">{modes}</div>}
    {large && <p className="rho-html-note">{uiText("This page is larger than")} {Math.round(htmlLimits.maxRenderBytes / 1024 / 1024)} {uiText("MB, so it shows as its source.")}</p>}
    {!framed && <p className="rho-html-note">{uiText("Pages cannot be shown here, so this shows the source.")}</p>}
    <DocumentEditorView view={props.view} projectId={props.projectId} client={props.client} active={props.active} documentVersion={doc?.version} documentRevision={doc?.revision}
      principalId={props.principalId} contextTarget={props.contextTarget} headerTarget={props.headerTarget} maxUnconfirmedBytes={maxUnconfirmedBytes}
      editable={editable} saveable={allowed(ops, 'document.save')} askable={allowed(ops, 'context.create')} extensionsFor={shell?.languageExtensions} />
  </div>;
  const prepared = page?.prepared, unread = prepared?.unread ?? [];
  const viewState = failure || problem ? 'error' : !page || !frameReady ? 'loading' : 'ready';
  return <div className="rho-html" data-rho-view-state={viewState} aria-label={buffer ? buffer.path : uiText("HTML page")}>
    {header ?? <div className="rho-html-bar">{modes}</div>}
    {prepared && prepared.web > 0 && <p className="rho-html-note">{uiText("This page names")} {prepared.web} {prepared.web === 1 ? uiText("file") : uiText("files")} {uiText("on the web, which it shows without.")}</p>}
    {unread.length > 0 && <p className="rho-html-note">{uiText("Shown without")} {unread.length === 1 ? uiText("a project file it names") : unread.length + (" " + uiText("project files it names"))}: {unread.slice(0, 4).join(', ')}{unread.length > 4 ? '…' : ''}</p>}
    {outside && <p className="rho-html-note">{uiText("Links outside the project are not opened here:")} {outside}</p>}
    {failure ? <p className="rho-html-wait" role="alert">{failure} <button onClick={retry}>{uiText("Try again")}</button></p>
      : problem ? <p className="rho-html-wait" role="alert">{problem}</p>
      : !page ? <p className="rho-html-wait" role="status">{uiText("Making the page…")}</p>
      : <iframe key={page.key} ref={frame} className={'rho-html-frame' + (isPanel ? ' panel' : '')} src={shell!.pageFrame} sandbox="allow-scripts" referrerPolicy="no-referrer" title={buffer?.path ?? uiText("HTML page")} />}
  </div>;
}
