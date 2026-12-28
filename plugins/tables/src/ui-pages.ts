import { filterErrorOverlay, usePageGeneration } from './ui-controls.js';
import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { useEffect, useMemo, useRef, useState } from 'react';
import { type GridApi, type IDatasource } from 'ag-grid-community';
import { observeTableDom, canonicalDom } from './dom-observation.js';
import { pageRows, type TableColumn as Column, type TableFilter as Filter } from './ui-shared.js';
import type { TableViewProps, TableLoadErrorInfo, UiClient } from './ui.js';

// A temporary filter belongs to this client and this exact table view. Never put a
// person's filter values in browser storage or silently apply them to a new snapshot.
const clientFilters = new WeakMap<UiClient, Map<string, Filter>>();

export function useTablePages({ view, projectId, client, selectable = true, renderObservation, active, selectionScope,
  sharedSelection, onTableData, onLoadError }: TableViewProps, api: React.RefObject<GridApi | null>) {
  const resource = view.bindings.data as { id: string; version: string } | undefined;
  const [meta, setMeta] = useState<{ columns: Column[]; total: number; filtered: number; entityKey: string | null; namespace: string | null } | null>(null);
  const queryKey = JSON.stringify([projectId, view.id, resource?.id, resource?.version]);
  const [filter, setFilter] = useState<Filter | null>(() => clientFilters.get(client)?.get(queryKey) ?? null);
  const [failure, setFailure] = useState('');
  const [failureInfo, setFailureInfo] = useState<TableLoadErrorInfo | null>(null);
  const [filterFailed, setFilterFailed] = useState(false);
  const [selected, setSelected] = useState(0);
  const loadedRowsMap = useRef<Map<number, Record<string, unknown>>>(new Map());
  const onTableDataRef = useRef(onTableData);
  onTableDataRef.current = onTableData;
  const sampleRows = useRef<Record<string, unknown>[]>([]);
  const selection = useRef<{ version: number } | null>(null);
  const entities = useRef(new Set<string>());
  const selectionQueue = useRef<Promise<unknown>>(Promise.resolve());
  const selectionConfirmed = useRef(false);
  const initial = useRef<any>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const report = useRef(renderObservation); report.current = renderObservation;
  const currentMeta = useRef(meta); currentMeta.current = meta;
  const currentQuery = useRef<any>({ offset: 0, limit: pageRows, sort: null, filter: null });
  const loadedPages = useRef(new Map<number, number>());
  const schedule = useRef<() => void>(() => {});
  const lastObservation = useRef('');
  const [observationFailure, setObservationFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!resource) return;
    let disposed = false;
    const shared = selectable ? client.call('interaction.selection.read', { projectId, scope: selectionScope ?? { kind: 'shared', id: view.id } }) : Promise.resolve(null);
    void Promise.all([client.call('data.page', { projectId, resource, offset: 0, limit: pageRows }), shared]).then(([page, picked]) => {
      if (disposed) return;
      if (picked) {
        selectionConfirmed.current = true;
        selection.current = { version: picked.version };
        if (picked.selection?.resource?.id === resource.id && picked.selection.resource.version === resource.version) entities.current = new Set(picked.selection.entities);
        setSelected(entities.current.size);
      }
      initial.current = page;
      sampleRows.current = Array.isArray(page.rows) ? page.rows.slice(0, 30) : [];
      loadedRowsMap.current.clear();
      if (Array.isArray(page.rows)) page.rows.forEach((r: Record<string, unknown>, idx: number) => loadedRowsMap.current.set(idx, r));
      onTableDataRef.current?.({ columns: (page.columns ?? []).map((c: Column) => c.name), entityKey: page.entityKey ?? null, total: page.total ?? 0, rows: Array.isArray(page.rows) ? page.rows : [], parseNote: page.parseNote ?? null });
      setMeta(page); setFailure(''); setFailureInfo(null); onLoadError?.(null);
    }, error => {
      if (disposed) return;
      const details = error?.error?.details ?? error?.details ?? {};
      const message = error?.error?.message ?? error?.message ?? "Rows could not be read.";
      const info: TableLoadErrorInfo = {
        kind: typeof (error?.error?.kind ?? error?.kind) === 'string' ? (error?.error?.kind ?? error?.kind) : undefined,
        code: typeof details.code === 'string' ? details.code : undefined,
        line: typeof details.line === 'number' ? details.line : undefined,
        row: typeof details.row === 'number' ? details.row : undefined,
        expectedFields: typeof details.expectedFields === 'number' ? details.expectedFields : undefined,
        actualFields: typeof details.actualFields === 'number' ? details.actualFields : undefined,
        path: typeof details.path === 'string' ? details.path : undefined,
        message,
      };
      setFailure(message);
      setFailureInfo(info);
      onLoadError?.(info);
    });
    return () => { disposed = true; };
  }, [client, projectId, resource?.id, resource?.version, attempt, selectable, view.id, selectionScope?.id]);
  // Another view of this version changed the shared selection: show it on the loaded rows
  // and keep it for rows loaded later. Grid changes made here are not published again.
  useEffect(() => {
    if (!sharedSelection || !meta?.entityKey || sharedSelection.version === selection.current?.version) return;
    const same = sharedSelection.resource?.id === resource?.id && sharedSelection.resource?.version === resource?.version;
    entities.current = new Set(same ? sharedSelection.entities : []);
    selection.current = { version: sharedSelection.version }; selectionConfirmed.current = true;
    setSelected(entities.current.size);
    api.current?.forEachNode(node => { if (node.data) node.setSelected(entities.current.has(String(node.data[meta.entityKey!]))); });
  }, [sharedSelection?.version, meta?.entityKey, resource?.id, resource?.version]);
  const filterRef = useRef(filter); filterRef.current = filter;

  const pages = usePageGeneration();
  const clearPages = () => {
    pages.invalidate();
    loadedPages.current.clear();
    loadedRowsMap.current.clear();
  };
  const datasource = useMemo<IDatasource>(() => ({
    getRows(params) {
      const current = pages.begin();
      const sort = params.sortModel[0];
      const first = !sort && !filterRef.current && params.startRow === 0 ? initial.current : null;
      initial.current = null;
      const request = first ? Promise.resolve(first) : client.call('data.page', { projectId, resource, offset: params.startRow, limit: pageRows, ...(sort ? { sort: { column: sort.colId, direction: sort.sort } } : {}), ...(filterRef.current ? { filter: filterRef.current } : {}) });
      request.then(page => {
        if (!current()) return params.failCallback();
        loadedPages.current.set(params.startRow, page.rows.length);
        if (loadedPages.current.size > 8) loadedPages.current.delete(loadedPages.current.keys().next().value!);
        if (Array.isArray(page.rows)) {
          page.rows.forEach((r: Record<string, unknown>, i: number) => loadedRowsMap.current.set(params.startRow + i, r));
          if (loadedRowsMap.current.size <= 500) {
            const ordered = [...loadedRowsMap.current.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
            onTableDataRef.current?.({ columns: (currentMeta.current?.columns ?? page.columns ?? []).map((c: Column) => c.name), entityKey: currentMeta.current?.entityKey ?? page.entityKey ?? null, total: page.total ?? currentMeta.current?.total ?? 0, rows: ordered });
          }
        }
        currentQuery.current = { offset: params.startRow, limit: pageRows, sort: sort ? { column: sort.colId, direction: sort.sort } : null, filter: filterRef.current };
        setFailure(''); setFilterFailed(false); setMeta(previous => previous ? { ...previous, filtered: page.filtered, total: page.total } : page);
        // The backend knows the exact filtered count. Reset an earlier short
        // result when the filter is removed, rather than retaining its end.
        params.successCallback(page.rows, page.filtered);
        schedule.current();
      }, error => {
        if (!current()) return params.failCallback();
        setFailure(error?.error?.message ?? error?.message ?? "Rows could not be read.");
        if (filterRef.current) {
          setFilterFailed(true);
          // The grid reads the template synchronously when its last row clears,
          // before React commits the error. A failed read has no known row count.
          api.current?.setGridOption('overlayNoRowsTemplate', filterErrorOverlay());
          params.successCallback([], 0);
        } else {
          params.failCallback();
        }
      });
    },
  }), [client, projectId, resource?.id, resource?.version]);

  useEffect(() => {
    if (!renderObservation) return;
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, frame = 0, generation = 0;
    const check = async () => {
      if (stopped || !root.current) return;
      const selectedGeneration = generation, ownerRoot = root.current;
      const value = await observeTableDom(ownerRoot, resource, currentMeta.current, api.current, currentQuery.current, loadedPages.current);
      if (stopped || selectedGeneration !== generation) return;
      const identity = canonicalDom([value.evidence, value.coverage]);
      if (lastObservation.current === identity) return;
      try { await report.current?.(value); lastObservation.current = identity; setObservationFailure(''); }
      catch { setObservationFailure(uiText("The view is kept. Its display receipt could not be confirmed.")); }
    };
    const enqueue = () => {
      generation++; clearTimeout(timer); cancelAnimationFrame(frame);
      // Background tabs suspend animation frames. Hidden evidence needs no data
      // paint and must be sent from the actual visibility event immediately.
      if (document.visibilityState !== 'visible') { void check(); return; }
      timer = setTimeout(() => { frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { void check(); }); }); }, 40);
    };
    schedule.current = enqueue;
    const size = new ResizeObserver(enqueue); if (root.current) size.observe(root.current);
    document.addEventListener('visibilitychange', enqueue); window.addEventListener('resize', enqueue); enqueue();
    return () => { stopped = true; clearTimeout(timer); cancelAnimationFrame(frame); size.disconnect(); document.removeEventListener('visibilitychange', enqueue); window.removeEventListener('resize', enqueue); };
    // Callback may change with a snapshot without resetting owner input/state.
  }, [!!renderObservation, resource?.id, resource?.version]);
  useEffect(() => { lastObservation.current = ''; schedule.current(); }, [active, renderObservation, meta]);
  const applyFilter = (next: Filter | null) => {
    const saved = clientFilters.get(client) ?? new Map<string, Filter>();
    saved.delete(queryKey);
    if (next && String(next.value ?? '').length <= 1024) saved.set(queryKey, next);
    if (saved.size > 32) saved.delete(saved.keys().next().value!);
    clientFilters.set(client, saved);
    setFailure(''); setFilterFailed(false);
    clearPages();
    setFilter(next); filterRef.current = next; api.current?.purgeInfiniteCache();
  };
  return {
    resource, meta, filter, setFailure, failure, setFailureInfo, failureInfo, filterFailed, selected,
    setSelected, loadedRowsMap, sampleRows, selection, entities, selectionQueue, selectionConfirmed, root,
    currentMeta, clearPages, schedule, observationFailure, setAttempt, datasource, applyFilter,
  };
}
