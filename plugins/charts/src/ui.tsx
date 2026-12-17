import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

// A scatter of two declared numeric columns of one table version. Every point carries its
// stable entity key, so a selection made here and a selection made in a table of the same
// version are the same selection: the host assigns both views one shared channel, and each
// view applies what the other wrote without publishing it again.
export interface UiClient { call(method: string, input: any): Promise<any> }
type Ref = { id: string; version: string };
type Point = { key: string; x: number | null; y: number | null };
type Plot = { points: Point[]; originalPoints: number; downsampled: boolean; spec: { entityKey: string; namespace: string; x: string; y: string } };
export interface SharedSelection { version: number; resource: Ref | null; entities: string[] }
export interface ScatterViewProps {
  view: { id: string; props: Record<string, unknown>; bindings: Record<string, unknown> };
  projectId: string;
  client: UiClient;
  // False when this session may read points but not share a selection.
  selectable?: boolean;
  // The channel the host assigns; views of one table version share it.
  selectionScope?: { kind: 'shared'; id: string };
  // That channel as the host last read it.
  sharedSelection?: SharedSelection | null;
  // Shared single-row view toolbar provided by the host shell; without one the scatter renders its own bar.
  toolbar?: (controls: ReactNode) => ReactNode;
}
const chartStyles = `
.rho-chart{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--color-surface,#fff);color:var(--color-ink,#202927);font-family:var(--font-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif)}
.rho-chart-bar{display:flex;align-items:center;gap:8px;min-height:36px;padding:4px 10px;border-bottom:1px solid var(--color-divider,#edf0ee);font-size:12px;color:var(--color-muted,#596560)}
.rho-chart-meta{display:inline-flex;align-items:center;gap:8px;font-size:12px;font-variant-numeric:tabular-nums;color:var(--color-muted,#596560)}
.rho-chart-meta strong{font-weight:600;color:var(--color-ink,#202927)}
.rho-chart-sel{padding:1px 7px;border-radius:999px;background:var(--color-accent-soft,#e5f1e9);color:var(--color-accent-strong,#164e3c);font-size:11.5px;font-weight:600}
.rho-chart-btn{min-height:26px;padding:2px 9px;border:1px solid var(--color-control-border,#cbd3ce);border-radius:6px;background:var(--color-surface,#fff);color:var(--color-ink,#202927);font:500 12px/1.3 inherit;cursor:pointer}
.rho-chart-btn:hover{background:var(--color-hover,#eef2ef)}
.rho-chart-bar .rho-chart-btn{margin-left:auto}
.rho-chart-alert{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px;border-bottom:1px solid var(--color-divider,#edf0ee);background:color-mix(in srgb,var(--color-failed,#b13f38) 8%,var(--color-surface,#fff));color:var(--color-failed,#b13f38);font-size:12px}
.rho-chart-values{max-height:38%;overflow:auto;border-top:1px solid var(--color-divider,#dadee0);padding:6px 12px 10px;font-size:13px;font-variant-numeric:tabular-nums}
.rho-chart-values>div,.rho-chart-values button{width:100%;display:grid;align-items:center;grid-template-columns:1.2fr 1fr 1fr;gap:8px;text-align:right;padding:7px 8px;line-height:1.4;overflow-wrap:anywhere}
.rho-chart-values>div{font-size:12px;color:var(--color-muted,#596560)}
.rho-chart-values button{border:0;background:none;font-size:inherit;font-weight:480;color:inherit}
.rho-chart-values button:disabled{opacity:1;cursor:default}
.rho-chart-values button:not(:disabled):hover,.rho-chart-values button[aria-pressed=true],.rho-chart-values button[data-inspect]{background:var(--color-accent-soft,#e5f1e9);color:var(--color-accent-strong,#164e3c)}
.rho-chart-values span:first-child{text-align:left;min-width:0}
.rho-chart-values b{display:inline-grid;place-items:center;margin-right:8px;width:20px;height:20px;background:var(--color-accent-strong,#164e3c);color:var(--color-surface,#fff);font-size:11px;border-radius:50%}
.rho-chart-stage{flex:1;min-height:0;position:relative}
.rho-chart-pt:hover .rho-chart-dot{stroke:var(--color-ink,#202927);stroke-width:1.5}
`;
let chartStylesAdded = false;
function ensureChartStyles() {
  if (chartStylesAdded || typeof document === 'undefined') return;
  chartStylesAdded = true;
  const s = document.createElement('style'); s.dataset.owner = 'rho-plugins.charts'; s.textContent = chartStyles; document.head.appendChild(s);
}
// Margins in pixels; the plot takes the rest of whatever space the view is given.
const margin = { left: 56, right: 18, top: 18, bottom: 40 };
const format = (value: number) => Math.abs(value) >= 1e4 || (value !== 0 && Math.abs(value) < 1e-2) ? value.toExponential(1) : String(Math.round(value * 100) / 100);
function extent(values: number[]): [number, number] {
  const low = Math.min(...values), high = Math.max(...values);
  return low === high ? [low - 1, high + 1] : [low, high];
}

export function ScatterView({ view, projectId, client, selectable = true, selectionScope, sharedSelection, toolbar }: ScatterViewProps) {
  ensureChartStyles();
  const resource = view.bindings.data as Ref | undefined;
  const x = String(view.props.x ?? ''), y = String(view.props.y ?? '');
  const scope = selectionScope ?? { kind: 'shared' as const, id: view.id };
  const [plot, setPlot] = useState<Plot | null>(null), [failure, setFailure] = useState(''), [attempt, setAttempt] = useState(0);
  const [inspected, inspect] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set());
  const known = useRef<number | null>(null), queue = useRef<Promise<unknown>>(Promise.resolve());
  const frame = useRef<HTMLDivElement | null>(null), [size, setSize] = useState({ width: 640, height: 400 });
  useEffect(() => {
    const element = frame.current; if (!element) return;
    const observer = new ResizeObserver(([entry]) => { const { width, height } = entry!.contentRect; if (width > 0 && height > 0) setSize({ width: Math.round(width), height: Math.round(height) }); });
    observer.observe(element);
    return () => observer.disconnect();
  }, [!!plot]);
  const box = { ...margin, width: Math.max(size.width, margin.left + margin.right + 40), height: Math.max(size.height, margin.top + margin.bottom + 40) };
  useEffect(() => {
    if (!resource) return;
    let current = true;
    client.call('data.plot', { projectId, resource, x, y }).then(value => { if (current) { setPlot(value); setFailure(''); } }, (error: any) => { if (current) setFailure(error?.error?.message ?? error?.message ?? 'Points could not be read.'); });
    return () => { current = false; };
  }, [client, projectId, resource?.id, resource?.version, x, y, attempt]);
  // Apply what another view of this version wrote; a write of our own is already shown.
  useEffect(() => {
    if (!sharedSelection || sharedSelection.version === known.current) return;
    known.current = sharedSelection.version;
    const same = sharedSelection.resource?.id === resource?.id && sharedSelection.resource?.version === resource?.version;
    setChosen(new Set(same ? sharedSelection.entities : []));
  }, [sharedSelection?.version, resource?.id, resource?.version]);
  function publish(next: Set<string>) {
    setChosen(next);
    if (!selectable || !resource) return;
    const entities = [...next];
    queue.current = queue.current.catch(() => undefined).then(async () => {
      const expectedVersion = known.current ?? (await client.call('interaction.selection.read', { projectId, scope })).version;
      const result = await client.call('interaction.selection.set', { projectId, scope, expectedVersion, changeId: 'chart-' + globalThis.crypto.randomUUID(), selection: entities.length ? { resource, entities } : null });
      known.current = result.version; setFailure('');
    }).catch(() => { known.current = null; setFailure('The shared selection could not be confirmed. Your picked points are kept here.'); });
  }
  const placed = useMemo(() => {
    if (!plot) return null;
    const complete = plot.points.filter((p): p is Point & { x: number; y: number } => typeof p.x === 'number' && typeof p.y === 'number');
    if (!complete.length) return { complete, missing: plot.points.length, sx: () => 0, sy: () => 0, xs: [0, 1] as [number, number], ys: [0, 1] as [number, number] };
    const xs = extent(complete.map(p => p.x)), ys = extent(complete.map(p => p.y));
    const sx = (v: number) => box.left + (v - xs[0]) / (xs[1] - xs[0]) * (box.width - box.left - box.right);
    const sy = (v: number) => box.height - box.bottom - (v - ys[0]) / (ys[1] - ys[0]) * (box.height - box.top - box.bottom);
    return { complete, missing: plot.points.length - complete.length, sx, sy, xs, ys };
  }, [plot, box.width, box.height]);
  if (!resource) return <p style={{ padding: 14, fontSize: 12.5, color: 'var(--color-muted, #596560)' }}>This view has no table.</p>;
  const count = !plot ? 'Reading points…' : plot.downsampled ? `${plot.points.length.toLocaleString()} of ${plot.originalPoints.toLocaleString()} points (every ${Math.ceil(plot.originalPoints / plot.points.length)}th)` : `${plot.points.length.toLocaleString()} points`;
  const any = chosen.size > 0;
  const numbered = placed && placed.complete.length > 0 && placed.complete.length <= 8;
  const visibleRows = placed?.complete.filter(p => numbered || chosen.has(p.key)).slice(0, 8) ?? [];
  const toggle = (key: string) => {
    if (!selectable) return;
    const next = new Set(chosen);
    if (next.has(key)) next.delete(key); else next.add(key);
    publish(next);
  };
  const barControls = <>
    <span className="rho-chart-meta" data-toolbar-lead="">
      <strong>{y}</strong><span>by</span><strong>{x}</strong><span>· {count}{placed?.missing ? ` · ${placed.missing} missing` : ''}</span>
      {any && <span className="rho-chart-sel">{chosen.size} selected</span>}
    </span>
    {any && selectable && <button className="rho-chart-btn" onClick={() => publish(new Set())}>Clear selection</button>}
  </>;
  const ticks = [0.25, 0.5, 0.75];
  return <div className="rho-chart">
    {toolbar ? toolbar(barControls) : <div className="rho-chart-bar" role="toolbar" aria-label="Scatter">{barControls}</div>}
    {failure && <div role="alert" className="rho-chart-alert"><span>{failure}</span><button className="rho-chart-btn" onClick={() => setAttempt(n => n + 1)}>Try again</button></div>}
    {placed && <div ref={frame} className="rho-chart-stage"><svg viewBox={`0 0 ${box.width} ${box.height}`} width={box.width} height={box.height} style={{ position: 'absolute', inset: 0, display: 'block' }} role="img"
      aria-label={`${y} by ${x}: ${placed.complete.length} points${any ? `, ${chosen.size} selected` : ''}`}>
      {ticks.map(t => {
        const gx = box.left + t * (box.width - box.left - box.right);
        const gy = box.top + t * (box.height - box.top - box.bottom);
        return <g key={t} stroke="var(--color-divider, #edf0ee)" strokeDasharray="2 3">
          <line x1={gx} y1={box.top} x2={gx} y2={box.height - box.bottom} />
          <line x1={box.left} y1={gy} x2={box.width - box.right} y2={gy} />
        </g>;
      })}
      <line x1={box.left} y1={box.height - box.bottom} x2={box.width - box.right} y2={box.height - box.bottom} stroke="var(--color-hairline-strong, #bcc8c1)" />
      <line x1={box.left} y1={box.top} x2={box.left} y2={box.height - box.bottom} stroke="var(--color-hairline-strong, #bcc8c1)" />
      {placed.complete.length > 0 && <g fontSize={11} fill="var(--color-muted, #596560)">
        <text x={box.left} y={box.height - box.bottom + 16} textAnchor="start">{format(placed.xs[0])}</text>
        <text x={box.width - box.right} y={box.height - box.bottom + 16} textAnchor="end">{format(placed.xs[1])}</text>
        <text x={box.left - 6} y={box.height - box.bottom} textAnchor="end">{format(placed.ys[0])}</text>
        <text x={box.left - 6} y={box.top + 10} textAnchor="end">{format(placed.ys[1])}</text>
        <text x={(box.left + box.width - box.right) / 2} y={box.height - 6} textAnchor="middle" fontWeight={600} fill="var(--color-ink, #202927)">{x}</text>
        <text x={14} y={(box.top + box.height - box.bottom) / 2} textAnchor="middle" fontWeight={600} fill="var(--color-ink, #202927)" transform={`rotate(-90 14 ${(box.top + box.height - box.bottom) / 2})`}>{y}</text>
      </g>}
      {placed.complete.map((p, i) => {
        const on = chosen.has(p.key);
        return <g key={p.key} className="rho-chart-pt" data-entity={p.key} data-selected={on || undefined} style={{ cursor: selectable ? 'pointer' : 'default' }}
          onMouseEnter={numbered ? () => inspect(p.key) : undefined} onMouseLeave={numbered ? () => inspect(null) : undefined} onClick={() => toggle(p.key)}>
          <title>{`${p.key}: ${x}=${format(p.x)}, ${y}=${format(p.y)}`}</title>
          <circle cx={placed.sx(p.x)} cy={placed.sy(p.y)} r={9} fill="transparent" />
          <circle className="rho-chart-dot" cx={placed.sx(p.x)} cy={placed.sy(p.y)} r={numbered ? (on || inspected === p.key ? 13 : 10) : on ? 5.5 : 3.5} fill={on ? 'var(--color-accent-strong, #164e3c)' : 'var(--color-accent, #1e6b52)'} fillOpacity={numbered ? 1 : any && !on ? 0.25 : 0.8} stroke={on ? 'var(--color-surface, #fff)' : 'none'} strokeWidth={1.5} />
          {numbered && <text pointerEvents="none" x={placed.sx(p.x)} y={placed.sy(p.y)} dy="0.35em" textAnchor="middle" fontSize="11" fontWeight="650" fill="var(--color-surface,#fff)">{i + 1}</text>}
        </g>;
      })}
    </svg></div>}
    {plot && !!visibleRows.length && <div className="rho-chart-values" role="group" aria-label="Plotted values">
      {!numbered && chosen.size > visibleRows.length && <small>Showing {visibleRows.length} selected points with coordinates.</small>}
      <div><span>{plot.spec.entityKey}</span><span>{x}</span><span>{y}</span></div>
      {visibleRows.map((p, i) => <button key={p.key} type="button" disabled={!selectable} aria-pressed={chosen.has(p.key)}
        data-inspect={inspected === p.key || undefined} onFocus={() => inspect(p.key)} onBlur={() => inspect(null)}
        onMouseEnter={() => inspect(p.key)} onMouseLeave={() => inspect(null)} onClick={() => toggle(p.key)}>
        <span>{numbered && <b aria-hidden="true">{i + 1}</b>}{p.key}</span><span>{p.x}</span><span>{p.y}</span>
      </button>)}
    </div>}
  </div>;
}

export const scatterEntry = {
  component: 'rho.scatter', componentVersion: '0.2.0', owner: 'rho-plugins.scatter', package: '@rho-workspace/plugin-charts',
  bindings: { data: 'resource' as const },
  requiredOperations: ['data.plot'],
  selection: ['table-entities' as const],
  View: ScatterView,
};
