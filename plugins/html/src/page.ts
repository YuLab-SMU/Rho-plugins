// What an HTML page needs from the project to show as it was made: the files its styles,
// scripts, images and fonts name, each as a path in the project. Nothing here reads a file or
// touches a page; the view does both.

// The protected resource is the browser tab: the page's own text, how many files it may take
// from the project, each file's size and all of them together. Past a limit the page shows
// without that file, and says so.
export const htmlLimits = { maxRenderBytes: 8 * 1024 * 1024, maxFiles: 64, maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024 };

export interface ProjectLink {
  path: string;
  page?: number;
}

// A reference resolved against the document's folder (or the project with a leading /), or
// null for one on the web, another scheme or a path that leaves the project.
export function projectPath(documentPath: string, target: string): string | null {
  let raw = target.trim().replace(/[?#].*$/, '');
  try { raw = decodeURIComponent(raw); } catch { return null; }
  if (!raw || raw.includes('\0') || raw.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return null;
  const parts = raw.startsWith('/') ? [] : documentPath.split('/').slice(0, -1);
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}

// Extracts a positive integer page target from a URL fragment such as "#page=4" or
// "#zoom=100&page=4&view=FitH" (case-insensitive). Returns undefined for missing, zero,
// negative, non-integer or unrelated fragments.
export function parsePageFragment(target: string): number | undefined {
  const hash = target.indexOf('#');
  if (hash < 0) return undefined;
  const fragment = target.slice(hash + 1).trim();
  if (!fragment) return undefined;
  for (const part of fragment.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key !== 'page') continue;
    const value = part.slice(eq + 1).trim();
    if (!/^\d+$/.test(value)) return undefined;
    const page = Number(value);
    return Number.isSafeInteger(page) && page >= 1 ? page : undefined;
  }
  return undefined;
}

// Resolves a project-internal link while separating an optional positive integer #page=N
// reading position from the confined project path. Never appends fragments into path.
export function resolveProjectLink(documentPath: string, target: string): ProjectLink | null {
  const path = projectPath(documentPath, target);
  if (!path) return null;
  const page = parsePageFragment(target);
  return page !== undefined ? { path, page } : { path };
}
// A reference to the web, which the page shows without.
export const onTheWeb = (target: string) => /^(https?:)?\/\//i.test(target.trim());

const types: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', vtt: 'text/vtt',
};
export const mediaType = (path: string) => types[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream';

// The url(...) a stylesheet names, other than the page's own anchors and data.
export function cssReferences(css: string) {
  const out: string[] = [];
  for (const match of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
    const target = match[2]!.trim();
    if (!target.startsWith('#') && !/^data:/i.test(target)) out.push(target);
  }
  return [...new Set(out)];
}

export function dataUrl(bytes: Uint8Array, type: string) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(binary)}`;
}

// The first thing the page runs: a link to anything but a place on the page is handed to the
// view, which opens a project file in Rho and leaves the web alone.
export const linkGuard = `document.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;var h=a.getAttribute('href')||'';if(h.charAt(0)==='#')return;e.preventDefault();parent.postMessage({type:'rho-html-link',href:h},'*');},true);`;

export const isRhoPanelPath = (path: string) => /\.rho\.html$/i.test(path);

export const panelThemeTokens = [
  '--color-canvas', '--color-surface', '--color-surface-subtle', '--color-well',
  '--color-ink', '--color-muted', '--color-meta',
  '--color-hairline', '--color-divider', '--color-control-border', '--color-hairline-strong',
  '--color-hover', '--color-selected', '--color-pressed',
  '--color-accent', '--color-accent-hover', '--color-accent-strong', '--color-accent-soft', '--color-accent-line', '--color-on-accent',
  '--color-verified', '--color-verified-soft', '--color-failed', '--color-failed-soft', '--color-failed-line',
  '--color-amber', '--color-amber-text', '--color-amber-soft', '--color-amber-line',
  '--font-ui', '--font-mono',
] as const;

const cleanCssValue = (value: string) => value.replace(/[{}<>]/g, '').trim();

// Low-specificity (:where) host theme bridge for *.rho.html interactive panels.
// Panels inherit the host's live light/dark palette and clean native control styles automatically,
// while any author rule overrides them cleanly without specificity wars.
export function buildPanelThemeCss(vars: Record<string, string>, scheme: 'light' | 'dark'): string {
  const decls = [`color-scheme:${scheme}`];
  for (const name of panelThemeTokens) {
    const raw = vars[name];
    if (!raw) continue;
    const cleaned = cleanCssValue(raw);
    if (cleaned) decls.push(`${name}:${cleaned}`);
  }
  return [
    `:root{${decls.join(';')}}`,
    ':where(*,*::before,*::after){box-sizing:border-box}',
    ':where(html,body){margin:0;background:var(--color-surface,#fff);color:var(--color-ink,#202927);font:14px/1.5 var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}',
    ':where(body){padding:16px}',
    ':where(a){color:var(--color-accent,#1e6b52)}',
    ':where(code,pre){font-family:var(--font-mono,ui-monospace,"SF Mono",Menlo,Consolas,monospace)}',
    ':where(pre){padding:10px 12px;border:1px solid var(--color-hairline,#e1e6e3);border-radius:8px;background:var(--color-well,#f3f5f5);overflow:auto}',
    ':where(hr){border:0;border-top:1px solid var(--color-divider,#edf0ee);margin:14px 0}',
    ':where(button,input,select,textarea){font:inherit;color:inherit}',
    ':where(button){display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:30px;padding:4px 11px;border:1px solid var(--color-control-border,#cbd3ce);border-radius:7px;background:var(--color-surface,#fff);color:var(--color-ink,#202927);font-weight:500;cursor:pointer}',
    ':where(button:hover:not(:disabled)){background:var(--color-hover,#eef2ef)}',
    ':where(button:disabled){opacity:.5;cursor:not-allowed}',
    ':where(input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea){padding:6px 10px;border:1px solid var(--color-control-border,#cbd3ce);border-radius:7px;background:var(--color-surface,#fff);color:var(--color-ink,#202927)}',
    ':where(input[type=range],input[type=checkbox],input[type=radio]){accent-color:var(--color-accent,#1e6b52)}',
    ':where(table){width:100%;border-collapse:collapse;font-size:13px}',
    ':where(th,td){padding:6px 10px;border-bottom:1px solid var(--color-divider,#edf0ee);text-align:left}',
    ':where(th){color:var(--color-muted,#596560);font-weight:600;background:var(--color-well,#f3f5f5)}',
  ].join('\n');
}

const safeJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

function defaultRandomToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

export interface SelectionGenerationIdentity {
  viewId: string;
  windowId: string;
  pageGeneration: number;
  token: string;
}

export interface SelectionEnvelope {
  viewId: string;
  windowId: string;
  generation: number;
  token: string;
  payload: unknown;
}

export interface SelectionPortLike {
  onmessage: ((event: MessageEvent<any>) => any) | null;
  close(): void;
}

export interface FrameReadyInput {
  source: unknown;
  origin: string;
  windowId?: string;
}

export interface PanelReadyInput {
  source: unknown;
  origin: string;
  data: unknown;
  port?: SelectionPortLike | null;
}

export interface SelectionChannelControllerOptions {
  viewId: string;
  enabled: boolean;
  nextGeneration?: () => number;
  createToken?: () => string;
  isActiveWindow?: (source: unknown, identity: SelectionGenerationIdentity) => boolean;
  onSelection: (payload: unknown, identity: SelectionGenerationIdentity) => void;
  onClear?: () => void;
}

export interface SelectionChannelController {
  onFrameReady(input: FrameReadyInput): SelectionGenerationIdentity | null;
  connectPort(input: PanelReadyInput): boolean;
  setEnabled(enabled: boolean): void;
  invalidate(clear?: boolean): void;
  dispose(): void;
  current(): SelectionGenerationIdentity | null;
  currentSource(): unknown;
  isConnected(): boolean;
}

interface ActiveGeneration {
  identity: SelectionGenerationIdentity;
  source: unknown;
  connected: boolean;
  port: SelectionPortLike | null;
  revoked: boolean;
}

// Manages the generation-scoped MessagePort lifecycle for an HTML view.
// Each genuine iframe load/remount/split produces a new (viewId, windowId, pageGeneration, token):
// - Old generation ports are explicitly revoked and closed before accepting a new generation.
// - Within one generation, at most one port handshake is accepted (prevents duplicate hijack).
// - Spoofed duplicate rho-html-ready messages from the already-loaded window are ignored so
//   untrusted page scripts cannot trick the host into minting/sending a fresh token.
// - Late messages on revoked ports or with mismatched identity envelopes are silently dropped.
// - Disabled/read-only replay mode rejects all port handshakes and never forwards selections.
export function createSelectionChannelController(options: SelectionChannelControllerOptions): SelectionChannelController {
  let enabled = Boolean(options.enabled);
  let disposed = false;
  let generationCounter = 0;
  let windowCounter = 0;
  const windowIds = new WeakMap<object, string>();
  let active: ActiveGeneration | null = null;

  function windowIdFor(source: unknown, explicit?: string): string {
    if (explicit) return explicit;
    if (source && (typeof source === 'object' || typeof source === 'function')) {
      let existing = windowIds.get(source);
      if (!existing) {
        existing = 'w' + (++windowCounter);
        windowIds.set(source, existing);
      }
      return existing;
    }
    return 'w' + (++windowCounter);
  }

  function closePort(port: SelectionPortLike | null | undefined) {
    if (!port) return;
    try { port.onmessage = null; } catch { /* ignore */ }
    try { port.close(); } catch { /* ignore */ }
  }

  function revoke(entry: ActiveGeneration | null, notifyClear: boolean) {
    if (!entry) return;
    const wasConnected = entry.connected;
    entry.revoked = true;
    const port = entry.port;
    entry.port = null;
    closePort(port);
    if (active === entry) active = null;
    if (notifyClear && wasConnected) options.onClear?.();
  }

  function onFrameReady(input: FrameReadyInput): SelectionGenerationIdentity | null {
    if (disposed || !input.source || input.origin !== 'null') return null;
    const windowId = windowIdFor(input.source, input.windowId);
    // Ignore duplicate/spoofed ready messages from the already-loaded window of the active generation.
    if (active && !active.revoked && active.source === input.source && active.identity.windowId === windowId) return null;
    revoke(active, false);
    const pageGeneration = options.nextGeneration ? options.nextGeneration() : ++generationCounter;
    const token = (options.createToken ?? defaultRandomToken)();
    const identity: SelectionGenerationIdentity = { viewId: options.viewId, windowId, pageGeneration, token };
    active = { identity, source: input.source, connected: false, port: null, revoked: false };
    return identity;
  }

  function connectPort(input: PanelReadyInput): boolean {
    const reject = () => {
      if (input.port && input.port !== active?.port) closePort(input.port);
      return false;
    };
    if (disposed || !enabled || !active || active.revoked) return reject();
    if (input.origin !== 'null' || !input.source || input.source !== active.source) return reject();
    if (active.connected || !input.port) return reject();
    const data = input.data as Record<string, unknown> | null | undefined;
    if (!data || typeof data !== 'object'
      || data.type !== 'rho-panel-ready'
      || data.viewId !== active.identity.viewId
      || data.windowId !== active.identity.windowId
      || data.generation !== active.identity.pageGeneration
      || data.token !== active.identity.token) {
      return reject();
    }
    const bound = active;
    const port = input.port;
    bound.connected = true;
    bound.port = port;
    port.onmessage = (event: MessageEvent<unknown>) => {
      if (disposed || !enabled || bound.revoked || active !== bound) return;
      const envelope = event?.data as Partial<SelectionEnvelope> | null | undefined;
      if (!envelope || typeof envelope !== 'object'
        || envelope.viewId !== bound.identity.viewId
        || envelope.windowId !== bound.identity.windowId
        || envelope.generation !== bound.identity.pageGeneration
        || envelope.token !== bound.identity.token
        || !Object.prototype.hasOwnProperty.call(envelope, 'payload')) {
        return;
      }
      if (options.isActiveWindow && !options.isActiveWindow(bound.source, bound.identity)) return;
      options.onSelection(envelope.payload, bound.identity);
    };
    return true;
  }

  function setEnabled(nextEnabled: boolean) {
    enabled = Boolean(nextEnabled);
    if (!enabled && active && active.port) {
      const wasConnected = active.connected;
      const port = active.port;
      active.port = null;
      active.connected = false;
      closePort(port);
      if (wasConnected) options.onClear?.();
    }
  }

  function invalidate(clear = false) {
    revoke(active, clear);
  }

  function dispose() {
    disposed = true;
    revoke(active, true);
  }

  return {
    onFrameReady,
    connectPort,
    setEnabled,
    invalidate,
    dispose,
    current: () => (active && !active.revoked ? active.identity : null),
    currentSource: () => (active && !active.revoked ? active.source : null),
    isConnected: () => Boolean(active && !active.revoked && active.connected && active.port),
  };
}

// Installed before project scripts inside interactive *.rho.html panels.
// Keeps the sending MessagePort and generation identity strictly inside its closure.
// A page load or synthetic/untrusted click must never attach items to the person's draft.
export function selectionBridgeScript(identity: SelectionGenerationIdentity): string {
  return `(function(){
    const viewId=${safeJson(identity.viewId)};
    const windowId=${safeJson(identity.windowId)};
    const generation=${safeJson(identity.pageGeneration)};
    const token=${safeJson(identity.token)};
    const channel = new MessageChannel();
    const publish = channel.port1.postMessage.bind(channel.port1);
    const schedule = setTimeout.bind(globalThis);
    const cancel = clearTimeout.bind(globalThis);
    const isArray = Array.isArray;
    parent.postMessage({type:'rho-panel-ready',viewId,windowId,generation,token},'*',[channel.port2]);
    let gesture = false;
    let gestureTimer;
    function begin(event) {
      if (!event || !event.isTrusted) return;
      gesture = true;
      if (gestureTimer !== undefined) cancel(gestureTimer);
      gestureTimer = schedule(function(){ gesture = false; }, 0);
    }
    for (const name of ['input','change','click','keydown']) addEventListener(name, begin, true);
    const api = Object.freeze({ select(items, filter) {
      if (!gesture) return;
      let copy = null;
      if (isArray(items) && items.length <= 64) {
        copy = [];
        for (let i = 0; i < items.length; i++) {
          const s = items[i];
          if (typeof s !== 'string' || s.length > 320) { copy = null; break; }
          copy.push(s);
        }
      }
      const valid = copy !== null && (filter === undefined || (typeof filter === 'string' && filter.length <= 240));
      publish({viewId,windowId,generation,token,payload: valid ? {items: copy, filter} : null});
    }});
    try { Object.defineProperty(window, 'rho', { value: api, writable: false, configurable: false }); }
    catch (_) { window.rho = api; }
  })();`;
}

// A sandboxed report cannot use storage or reach the parent DOM. Only exchange its
// vertical offset with the frame that loaded this render, never page text or links.
export function scrollBridgeScript(token: string): string {
  return `(function(){
    const token=${safeJson(token)};
    addEventListener('load',function(){
      addEventListener('scroll',function(){parent.postMessage({type:'rho-html-offset',token,top:scrollY},'*')},{passive:true});
      parent.postMessage({type:'rho-html-mounted',token},'*');
    },{once:true});
    addEventListener('message',function(e){
      if(e.source===parent&&e.data?.type==='rho-html-restore'&&e.data.token===token&&Number.isFinite(e.data.top))
        scrollTo({top:e.data.top,behavior:'instant'});
    });
  })();`;
}

// Updates <style id="rho-host-theme"> in-place when the host toggles light/dark mode so
// interactive controls inside *.rho.html keep their state without reloading the iframe.
export function panelThemeBridgeScript(token: string): string {
  const t = safeJson(token);
  return `addEventListener('message',function(e){if(e.source!==parent||!e.data||e.data.type!=='rho-html-theme'||e.data.token!==${t}||typeof e.data.css!=='string')return;var s=document.getElementById('rho-host-theme');if(!s){s=document.createElement('style');s.id='rho-host-theme';if(document.head)document.head.prepend(s);}if(s)s.textContent=e.data.css;if(e.data.scheme==='dark'||e.data.scheme==='light')document.documentElement.dataset.rhoTheme=e.data.scheme;});`;
}

// Read-only visual probe listener inside sandboxed HTML frames: returns a bounded structural
// summary (including open ShadowRoots) only when asked with this frame's per-render token.
export function htmlVisualProbeScript(token: string): string {
  const t = safeJson(token);
  return `addEventListener('message',function(e){if(e.source!==parent||!e.data||e.data.type!=='rho-visual-probe'||e.data.token!==${t})return;try{var c=function(s,n){var v=String(s||'').replace(/\\s+/g,' ').trim();return v.length>n?v.slice(0,n-1)+'…':v};var vis=function(el){var st=getComputedStyle(el);if(st.display==='none'||st.visibility==='hidden'||st.opacity==='0')return false;var r=el.getBoundingClientRect();return r.width>0&&r.height>0};var headings=[],alerts=[],controls=[],svgs=0,shadows=0,texts=[];var walk=function(root,d){if(d>12)return;var ch=root.children;for(var i=0;i<ch.length;i++){var el=ch[i];var tag=(el.tagName||'').toLowerCase();if((tag==='svg'||tag==='canvas')&&vis(el))svgs++;if((tag==='h1'||tag==='h2'||tag==='h3')&&headings.length<6&&vis(el)){var ht=c(el.textContent,80);if(ht)headings.push(ht)}if((el.getAttribute('role')==='alert'||(el.className&&String(el.className).indexOf('error')>=0))&&alerts.length<4&&vis(el)){var at=c(el.textContent,120);if(at)alerts.push(at)}if((tag==='button'||tag==='a'||el.getAttribute('role')==='button')&&controls.length<8&&vis(el)){var bt=c(el.textContent||el.getAttribute('aria-label'),48);if(bt)controls.push(bt)}if(el.shadowRoot){shadows++;if(texts.length<3){var stx=c(el.shadowRoot.textContent,140);if(stx)texts.push(stx)}walk(el.shadowRoot,d+1)}if(el.children&&el.children.length)walk(el,d+1)}};if(document.body)walk(document.body,0);var bodyText=document.body?c(document.body.innerText,200):'';var shadowText=texts.length?c(texts.join(' | '),140):'';var combined=[bodyText,shadowText].filter(Boolean).join(' | ').slice(0,300);parent.postMessage({type:'rho-visual-report',token:${t},probeId:e.data.probeId,report:{title:c(document.title,100)||undefined,state:'ok',headings:headings.length?headings:undefined,alerts:alerts.length?alerts:undefined,controls:controls.length?controls:undefined,textExcerpt:combined||undefined,svgCanvasCount:svgs||undefined,shadowRootCount:shadows||undefined}},'*')}catch(err){parent.postMessage({type:'rho-visual-report',token:${t},probeId:e.data.probeId,report:{state:'timeout'}},'*')}});`;
}

export function buildFrameGuardScript(options: {
  identity: SelectionGenerationIdentity;
  panel: boolean;
  themedPanel: boolean;
}): string {
  const { identity, panel, themedPanel } = options;
  return (panel ? selectionBridgeScript(identity) : '')
    + linkGuard
    + scrollBridgeScript(identity.token)
    + (themedPanel ? panelThemeBridgeScript(identity.token) : '')
    + htmlVisualProbeScript(identity.token);
}
