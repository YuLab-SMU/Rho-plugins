import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createGrid, type Column, type GridApi, type GridOptions } from 'ag-grid-community';
import { pageRows, rowHeights, type Density } from './ui-shared.js';

// A background preview can stop receiving frames without a visibilitychange.
// Keep one pending paint per operation and apply the latest committed inputs.
// Data reads, selection writes and visibility receipts do not wait for a paint.
export function useGridFrame(paint: () => void) {
  const latest = useRef<(() => void) | null>(paint);
  const frame = useRef<number | null>(null);
  useLayoutEffect(() => { latest.current = paint; });
  useLayoutEffect(() => () => {
    latest.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);
  return useCallback(() => {
    if (!latest.current || frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      latest.current?.();
    });
  }, []);
}

// Compare before dispatch. React can keep equal-value updates queued until the
// next render, which may never happen during repeated height-only resizes.
export function useGridViewport(root: RefObject<HTMLElement | null>, api: RefObject<GridApi | null>, total: number, density: Density) {
  type Range = { from: number; to: number } | null;
  const [viewRange, setViewRange] = useState<Range>(null);
  const [edges, setEdges] = useState({ more: false, scrolledLeft: false });
  const lastRange = useRef(viewRange), lastEdges = useRef(edges);
  const measureScroll = useCallback(() => {
    const v = root.current?.querySelector<HTMLElement>('.ag-body-horizontal-scroll-viewport, .ag-grid-viewport');
    const more = !!v && v.scrollLeft + v.clientWidth < v.scrollWidth - 1;
    const scrolledLeft = !!v && v.scrollLeft > 1;
    if (more === lastEdges.current.more && scrolledLeft === lastEdges.current.scrolledLeft) return;
    lastEdges.current = { more, scrolledLeft };
    setEdges(lastEdges.current);
  }, [root]);
  const updateRange = useCallback(() => {
    const publish = (next: Range) => {
      if (lastRange.current?.from === next?.from && lastRange.current?.to === next?.to) return;
      lastRange.current = next;
      setViewRange(next);
    };
    if (total <= pageRows) return publish(null);
    const vp = root.current?.querySelector<HTMLElement>('.ag-grid-viewport, .ag-body-viewport');
    const vscroll = root.current?.querySelector<HTMLElement>('.ag-body-vertical-scroll-viewport');
    const scroller = vp && vp.scrollHeight > vp.clientHeight ? vp : vscroll;
    const rh = rowHeights[density];
    if (scroller && scroller.clientHeight > 0) {
      const headerH = scroller === vp ? (root.current?.querySelector<HTMLElement>('.ag-header')?.offsetHeight ?? 0) : 0;
      const bodyH = Math.max(rh, scroller.clientHeight - headerH);
      const from = Math.max(1, Math.min(total, Math.floor(scroller.scrollTop / rh) + 1));
      const to = Math.max(from, Math.min(total, Math.floor((scroller.scrollTop + bodyH - 1) / rh) + 1));
      return publish({ from, to });
    }
    const grid = api.current;
    if (!grid) return;
    const first = grid.getFirstDisplayedRowIndex(), last = grid.getLastDisplayedRowIndex();
    if (first >= 0 && last >= first) publish({ from: first + 1, to: Math.min(total, last + 1) });
  }, [root, api, total, density]);
  return { ...edges, viewRange, measureScroll, updateRange };
}

// Auto-sizing re-measures cells and refreshes the displayed columns. AG Grid
// keeps cleanup callbacks for the old header focus handlers until grid teardown.
// A pane resize needs only the space available for the same content widths.
export function useGridSizing({ root, api, active, isWide, maxWidth, measureScroll, updateRange }: {
  root: RefObject<HTMLElement | null>;
  api: RefObject<GridApi | null>;
  active: boolean;
  isWide: boolean;
  maxWidth?: number;
  measureScroll: () => void;
  updateRange: () => void;
}) {
  const userResized = useRef(false);
  const lastWidth = useRef(0);
  const measured = useRef(new WeakMap<Column, number>());
  const readViewport = useGridFrame(() => { measureScroll(); updateRange(); });
  const layoutColumns = useGridFrame(() => {
    const el = root.current, grid = api.current;
    if (!active || !el?.offsetWidth || !grid || grid.isDestroyed()) return;
    lastWidth.current = el.offsetWidth;
    if (!isWide && !userResized.current) {
      const cols = grid.getAllDisplayedColumns();
      if (cols.some(col => !measured.current.has(col))) {
        grid.autoSizeAllColumns();
        for (const col of cols) measured.current.set(col, col.getActualWidth());
      }
      const viewport = el.querySelector<HTMLElement>('.ag-grid-viewport, .ag-body-viewport');
      const available = viewport?.clientWidth ?? el.clientWidth;
      const cap = maxWidth && available > 160 ? Math.max(116, Math.min(maxWidth, Math.floor(available * 0.45))) : Infinity;
      const adjusted: Array<{ key: string; newWidth: number }> = [];
      let cursor = 0;
      for (const col of cols) {
        const def = col.getColDef();
        let width = def.suppressAutoSize ? col.getActualWidth() : Math.min(measured.current.get(col)!, cap);
        // Keep the digits of a right-aligned value inside a narrow pane.
        if (maxWidth && def.type === 'rightAligned' && cursor < available - 76 && cursor + width > available) {
          width = Math.max(76, available - cursor - 2);
        }
        if (width !== col.getActualWidth()) adjusted.push({ key: col.getColId(), newWidth: width });
        cursor += width;
      }
      if (cursor > 0 && cursor < available - 2) grid.sizeColumnsToFit();
      else if (adjusted.length) grid.setColumnWidths(adjusted);
    }
    readViewport();
  });
  const fitColumns = useCallback(() => {
    measured.current = new WeakMap();
    layoutColumns();
  }, [layoutColumns]);
  useEffect(() => {
    const el = root.current;
    if (!active || !el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (el.offsetWidth && el.offsetWidth !== lastWidth.current) layoutColumns();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, root, layoutColumns]);
  return { fitColumns, layoutColumns, userResized };
}

export function cellSpan(className: string, text = '', title?: string) {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  if (title !== undefined) span.title = title;
  if (className === 'rho-table-skel') span.setAttribute('aria-hidden', 'true');
  return span;
}

// The React grid queued state updates on every resize even when its row
// containers, sticky widths and pinned overflow had not changed. Let AG Grid
// manage those nodes directly. React owns the host and the surrounding controls.
export function TableGrid({ gridRef, ...props }: GridOptions & { gridRef: RefObject<GridApi | null> }) {
  const host = useRef<HTMLDivElement>(null);
  const previous = useRef(props);
  useLayoutEffect(() => {
    const grid = createGrid(host.current!, previous.current);
    gridRef.current = grid;
    return () => {
      gridRef.current = null;
      grid.destroy();
    };
  }, [gridRef]);

  // Coalesce column changes before they reach the rows of a paused preview.
  const updateColumns = useGridFrame(() => {
    if (!gridRef.current || previous.current.columnDefs === props.columnDefs) return;
    previous.current = props;
    gridRef.current.setGridOption('columnDefs', props.columnDefs);
  });
  useLayoutEffect(() => {
    const prev = previous.current;
    // Row identity belongs to the initial data source. Only forward changed
    // options, so a shell render cannot reset a live grid's column state.
    const updates = Object.fromEntries(Object.entries(props).filter(([key, value]) =>
      key !== 'columnDefs' && key !== 'getRowId' && prev[key as keyof GridOptions] !== value));
    previous.current = { ...props, columnDefs: prev.columnDefs };
    if (Object.keys(updates).length) gridRef.current?.updateGridOptions(updates);
    if (prev.columnDefs !== props.columnDefs) updateColumns();
  }, [props, gridRef, updateColumns]);
  return <div ref={host} style={{ width: '100%', height: '100%' }} />;
}
