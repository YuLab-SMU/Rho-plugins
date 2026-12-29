import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
// Optional browser entry for rho.media. Bytes are read in bounded chunks from the
// exact bound version and shown as an object URL; the renderer never writes and never
// changes the resource. A file larger than the budget is reported, not truncated
// silently.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { readWhole, mediaByteBudget, type UiClient, type Ref } from './ui-bytes.js';
import { mediaUrl } from './ui-url.js';
export { readWhole, mediaByteBudget } from './ui-bytes.js';

export interface MediaViewProps {
  view: { id: string; props: Record<string, unknown>; bindings: Record<string, unknown> };
  projectId: string;
  client: UiClient;
  active: boolean;
  maxReadBytes?: number;
  maxDisplayBytes?: number;
  mimeType?: string;
  errorAction?: React.ReactNode;
  // Fit scales the figure to the room it has, at most twice its own pixels; otherwise it
  // uses the selected zoom and scrolls. The host draws the switch and learns the size.
  fit?: boolean;
  zoom?: number;
  /** Centre an inspected area on toolbar zoom, in normalized image coordinates. */
  zoomFocus?: { x: number; y: number };
  onScale?: (scale: number) => void;
  onZoom?: (scale: number) => void;
  onSize?: (size: { width: number; height: number }) => void;
}
type Source = ReturnType<typeof mediaUrl>;
type Loaded = { request: object; office: React.ReactElement } | { request: object; source: Source; bytes: number; mimeType: string } | { problem: string };

const message = { padding: '12px 14px', margin: 0, fontSize: 13, color: 'var(--color-muted, #596560)' } as const;

export function MediaView(props: MediaViewProps) {
  const resource = props.view.bindings.data as Ref | undefined;
  const title = typeof props.view.props.title === 'string' ? props.view.props.title : 'media';
  // Drop the old <img> in the same render that retires its request. An
  // effect cleanup can otherwise revoke the URL while the image still uses it.
  const request = useMemo(() => ({}), [props.client, props.projectId, resource?.id, resource?.version, props.active, props.maxReadBytes, props.maxDisplayBytes, props.mimeType, title]);
  const [state, setState] = useState<Loaded | { problem: 'reading' } | null>(null);

  useEffect(() => {
    if (!props.active) { setState(null); return; }
    if (!resource?.id || !resource?.version) { setState({ problem: uiText("This view has no media bound.") }); return; }
    let source: Source | undefined, live = true;
    const controller = new AbortController();
    setState({ problem: 'reading' });
    (async () => {
      try {
        const bytes = await readWhole(props.client, props.projectId, resource, props.maxDisplayBytes ?? mediaByteBudget, props.maxReadBytes, controller.signal);
        if (!live) return;
        const resolvedMime = props.mimeType ?? (/\.pdf$/i.test(title) ? 'application/pdf' : 'application/octet-stream');
        if (resolvedMime.startsWith('application/vnd.openxmlformats-officedocument.')) {
          const { readOffice } = await import('./ui-office.js');
          if (live) setState({ request, office: readOffice(bytes, resolvedMime) });
          return;
        }
        const blob = resolvedMime === 'image/tiff'
          ? await (await import('./ui-tiff.js')).tiffPreview(bytes, controller.signal)
          : new Blob([bytes], { type: resolvedMime });
        if (!live) return;
        source = mediaUrl(blob);
        setState({ request, source, bytes: bytes.length, mimeType: resolvedMime });
      } catch (error: any) {
        if (live) setState({ problem: error?.error?.message ?? error?.message ?? uiText("This media could not be read.") });
      }
    })();
    return () => { live = false; controller.abort(); source?.release(); };
  }, [request]);

  const label = useMemo(() => typeof resource?.version === 'string' ? resource.version.slice(0, 8) : '', [resource?.version]);

  // An inactive view is not reading: it is waiting for its tab to be selected, and saying
  // "Reading" forever would describe work that never started.
  if (!props.active) return <p data-rho-view-state="empty" style={message}>{title}{label && <> {uiText("· version")} {label}</>} {uiText("— open this tab to load it.")}</p>;
  if (!state || 'request' in state && state.request !== request || 'problem' in state && state.problem === 'reading') return <p data-rho-view-state="loading" style={message}>{uiText("Reading")} {title}…</p>;
  if ('problem' in state) return <p data-rho-view-state="error" style={message} role="status">{state.problem}{label && <> {uiText("· version")} {label}</>} {props.errorAction}</p>;
  if ('office' in state) return state.office;
  if (state.mimeType === 'application/pdf' || /\.pdf$/i.test(title)) {
    return <div data-rho-view-state="ready" className="rho-media-pdf" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, height: '100%' }}>
      <div className="rho-media-pdf-bar" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '6px 12px', borderBottom: '1px solid var(--color-divider, #edf0ee)', fontSize: 12.5, color: 'var(--color-muted, #596560)', background: 'var(--color-surface, #fff)' }}>
        <span>{uiText("PDF document ·")} {(state.bytes / 1024).toFixed(state.bytes < 10240 ? 1 : 0)} KB</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <a href={state.source.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--color-accent-strong, #164e3c)', fontWeight: 500, textDecoration: 'none' }}>{uiText("Open in new tab")}</a>
          <a href={state.source.url} download={title} style={{ color: 'var(--color-ink, #202927)', fontWeight: 500, textDecoration: 'none', padding: '2px 8px', border: '1px solid var(--color-control-border, #cfd6d2)', borderRadius: 5 }}>{uiText("Download")}</a>
        </span>
      </div>
      <iframe src={state.source.url} title={title} style={{ flex: 1, width: '100%', height: '100%', minHeight: 0, border: 0, background: 'var(--color-well, #f3f5f5)' }} />
    </div>;
  }
  return <Figure key={state.source.url} source={state.source} onZoom={props.onZoom} zoomFocus={props.zoomFocus} onScale={props.onScale} title={title} fit={props.fit ?? true} zoom={props.zoom ?? 1} onSize={props.onSize} />;
}

const maxUpscale = 2;
function Figure({ source, title, fit, zoom, zoomFocus, onSize, onScale, onZoom }: {
  source: Source; title: string; fit: boolean; zoom: number;
} & Pick<MediaViewProps, 'onSize' | 'onScale' | 'onZoom' | 'zoomFocus'>) {
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLDivElement>(null), [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [room, setRoom] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = box.current; if (!element || !fit || failed) return;
    const measure = () => setRoom({ width: element.clientWidth - 24, height: element.clientHeight - 24 });
    measure(); const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [fit, failed]);
  const scale = fit && natural && room ? Math.max(0, Math.min(room.width / natural.width, room.height / natural.height, maxUpscale)) : fit ? 1 : zoom;
  const size = natural ? { width: Math.max(1, Math.round(natural.width * scale)), height: Math.max(1, Math.round(natural.height * scale)) } : undefined;
  // A fitted figure that fills less than half its room's height sits at the top, under the
  // line that names it, instead of floating in the middle of a tall narrow screen.
  const middle = fit && !(size && room && size.height < room.height / 2);
  // Prefer the cursor on wheel input. Toolbar zoom follows an inspected area
  // or the viewport centre. Browser scroll clamping happens before layout
  // effects run, so remember the old position while scrolling.
  const centre = useRef({ x: .5, y: .5 });
  const pin = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const remember = () => {
    const el = box.current, image = el?.querySelector('img');
    if (!el || !image) return;
    const frame = el.getBoundingClientRect(), rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    centre.current = {
      x: rect.width < el.clientWidth ? .5 : (frame.left + el.clientWidth / 2 - rect.left) / rect.width,
      y: rect.height < el.clientHeight ? .5 : (frame.top + el.clientHeight / 2 - rect.top) / rect.height,
    };
  };
  useLayoutEffect(() => {
    const el = box.current, image = el?.querySelector('img');
    if (!el || !image || !natural || scale <= 0) return;
    const frame = el.getBoundingClientRect(), rect = image.getBoundingClientRect();
    const target = pin.current ?? { ...(zoomFocus ?? centre.current), left: el.clientWidth / 2, top: el.clientHeight / 2 };
    el.scrollLeft = fit ? 0 : el.scrollLeft + rect.left - frame.left + target.x * rect.width - target.left;
    el.scrollTop = fit ? 0 : el.scrollTop + rect.top - frame.top + target.y * rect.height - target.top;
    pin.current = null;
    remember();
    onScale?.(scale);
  }, [fit, scale, natural, onScale, zoomFocus?.x, zoomFocus?.y]);
  useLayoutEffect(() => {
    const el = box.current, image = el?.querySelector('img');
    if (!el || !image || !onZoom || !natural || failed) return;
    const wheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 16);
      const next = Math.min(8, Math.max(.01, scale * Math.exp(-Math.max(-120, Math.min(120, delta)) / 400)));
      if (next === scale) return;
      const frame = el.getBoundingClientRect(), rect = image.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pin.current = {
        x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height,
        left: event.clientX - frame.left, top: event.clientY - frame.top,
      };
      onZoom(next);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [natural, scale, onZoom, failed]);
  if (failed) return <p role="status" data-rho-view-state="error" style={message}>{uiText("This image could not be decoded. Check the file or open it in an external viewer.")}</p>;
  return <figure ref={box} onScroll={remember} data-rho-view-state={natural ? 'ready' : 'loading'}
    data-fit={fit ? 'fit' : zoom === 2 ? 'double' : zoom === 1 ? 'actual' : 'custom'}
    {...(fit ? {} : { 'data-scroll-region': '', tabIndex: 0, 'aria-label': title + ' ' + uiText("at {0}% zoom", Math.round(scale * 100)) })}
    style={{ margin: 0, padding: 12, flex: 1, minHeight: 0, minWidth: 0, height: '100%', display: 'flex', alignItems: middle ? 'center' : 'flex-start', justifyContent: fit ? 'center' : 'flex-start', overflow: fit ? 'hidden' : 'auto', overflowAnchor: 'none' }}>
    <img ref={source.attach} src={source.url} alt={title} onError={() => setFailed(true)}
      onLoad={event => { const image = event.currentTarget, next = { width: image.naturalWidth, height: image.naturalHeight }; setNatural(next); onSize?.(next); }}
      style={{ flex: 'none', margin: fit ? 0 : 'auto', width: size?.width, height: size?.height, maxWidth: fit ? '100%' : 'none', visibility: natural ? 'visible' : 'hidden' }} />
  </figure>;
}
