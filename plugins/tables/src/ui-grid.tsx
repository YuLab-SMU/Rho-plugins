import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AgGridReact, type AgGridReactProps } from 'ag-grid-react';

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

// AG Grid queues work for each displayed row when column definitions change.
// Mount with the initial columns, then coalesce changes before they reach the grid.
export function TableGrid({ columnDefs, ...props }: AgGridReactProps) {
  const [columns, setColumns] = useState(columnDefs);
  const update = useGridFrame(() => setColumns(columnDefs));
  useLayoutEffect(() => {
    if (columns !== columnDefs) update();
  }, [columns, columnDefs, update]);
  return <AgGridReact {...props} columnDefs={columns} />;
}
