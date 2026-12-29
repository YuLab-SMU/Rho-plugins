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
  // Fit scales the figure to the room it has, at most twice its own pixels; otherwise it
  // uses the selected zoom and scrolls. The host draws the switch and learns the size.
  fit?: boolean;
  zoom?: 1 | 2;
  onSize?: (size: { width: number; height: number }) => void;
}
type Source = ReturnType<typeof mediaUrl>;
type Loaded = { request: object; source: Source; bytes: number; mimeType: string } | { problem: string };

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
    setState({ problem: uiText("reading") });
    (async () => {
      try {
        const bytes = await readWhole(props.client, props.projectId, resource, props.maxDisplayBytes ?? mediaByteBudget, props.maxReadBytes, controller.signal);
        if (!live) return;
        const resolvedMime = props.mimeType ?? (/\.pdf$/i.test(title) ? 'application/pdf' : 'application/octet-stream');
        const blob = new Blob([bytes], { type: resolvedMime });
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
  if ('problem' in state) return <p data-rho-view-state="error" style={message} role="status">{state.problem}{label && <> {uiText("· version")} {label}</>}</p>;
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
  return <Figure source={state.source} title={title} fit={props.fit ?? true} zoom={props.zoom ?? 1} onSize={props.onSize} />;
}

const maxUpscale = 2;
function Figure({ source, title, fit, zoom, onSize }: { source: Source; title: string; fit: boolean; zoom: 1 | 2; onSize?: MediaViewProps['onSize'] }) {
  const box = useRef<HTMLDivElement>(null), [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [room, setRoom] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = box.current; if (!element || !fit) return;
    const measure = () => setRoom({ width: element.clientWidth - 24, height: element.clientHeight - 24 });
    measure(); const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [fit]);
  const scale = fit && natural && room ? Math.max(0, Math.min(room.width / natural.width, room.height / natural.height, maxUpscale)) : fit ? 1 : zoom;
  const size = natural ? { width: Math.floor(natural.width * scale), height: Math.floor(natural.height * scale) } : undefined;
  // A fitted figure that fills less than half its room's height sits at the top, under the
  // line that names it, instead of floating in the middle of a tall narrow screen.
  const middle = fit && !(size && room && size.height < room.height / 2);
  return <figure ref={box} data-rho-view-state={natural ? 'ready' : 'loading'} data-fit={fit ? 'fit' : zoom === 2 ? 'double' : 'actual'} {...(fit ? {} : { 'data-scroll-region': '', tabIndex: 0, 'aria-label': title + (" " + (zoom === 2 ? uiText("at double size") : uiText("at its own size"))) })}
    style={{ margin: 0, padding: 12, flex: 1, minHeight: 0, height: '100%', display: 'flex', alignItems: middle ? 'center' : 'flex-start', justifyContent: fit ? 'center' : 'flex-start', overflow: fit ? 'hidden' : 'auto' }}>
    <img ref={source.attach} src={source.url} alt={title} onLoad={event => { const image = event.currentTarget, next = { width: image.naturalWidth, height: image.naturalHeight }; setNatural(next); onSize?.(next); }}
      style={{ flex: 'none', width: size?.width, height: size?.height, maxWidth: fit ? '100%' : 'none', visibility: natural ? 'visible' : 'hidden' }} />
  </figure>;
}
