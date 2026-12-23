import { digest, requireThat, type ProjectRecords, type RecordChange } from '@rho-workspace/plugin-contracts';

// The output pages are already immutable and remain files. Only the index
// belongs in the service transaction. Keep the original array order and
// distinguish an omitted receipt list from an empty one on old projects.
type Index = Record<string, any>;
const collections = ['cells', 'receipts', 'retiredRuns', 'checkpointReceipts', 'dispatchPhases', 'supervisorSeqs'] as const;
const kind = 'notebook';
const header = 'index';
function split(index: Index) {
  const meta = { ...index };
  const external = !Array.isArray(meta.cells);
  if (external) {
    requireThat(meta.cells?.format === 2 && Array.isArray(meta.cells.records), 'invalid', 'Unknown Notebook index.');
    meta.cells = meta.cells.records;
  }
  const fields: string[] = [];
  const records = new Map<string, unknown>();
  for (const field of collections) {
    const values = meta[field];
    if (values === undefined) continue;
    fields.push(field);
    delete meta[field];
    const array = field === 'cells' || field === 'receipts';
    requireThat(array === Array.isArray(values) && values && typeof values === 'object', 'invalid', 'Invalid Notebook records.');
    for (const [key, value] of Object.entries<any>(values)) {
      const identity = array ? value.cellId : key;
      const id = field + '/' + identity;
      requireThat(typeof identity === 'string' && identity.length > 0 && !records.has(id), 'invalid', 'Missing or duplicate Notebook identity.');
      records.set(id, value);
    }
  }
  return new Map([[header, { meta, fields, external }], ...records] as [string, unknown][]);
}

export class KernelRecordIndex {
  private previous = new Map<string, { version: number; signature: string }>();
  constructor(private records: ProjectRecords) {}
  read(): Index | null {
    const rows = this.records.list(kind);
    this.previous.clear();
    if (!rows.length) return null;
    const root = rows.find(row => row.id === header)?.body as Index | undefined;
    requireThat(root && Array.isArray(root.fields) && root.fields.includes('cells'), 'storage', 'Notebook index is missing.');
    const state = { ...root.meta };
    const parts = new Map<string, [string, unknown][]>();
    for (const row of rows) {
      this.previous.set(row.id, { version: row.version, signature: digest(JSON.stringify(row.body)) });
      if (row.id === header) continue;
      const slash = row.id.indexOf('/'), field = row.id.slice(0, slash);
      requireThat(slash > 0 && root.fields.includes(field), 'storage', 'Unexpected Notebook row.');
      const values = parts.get(field) ?? [];
      values.push([row.id.slice(slash + 1), row.body]);
      parts.set(field, values);
    }
    for (const field of collections) {
      if (!root.fields.includes(field)) continue;
      const entries = parts.get(field) ?? [];
      state[field] = field === 'cells' || field === 'receipts' ? entries.map(([, value]) => value) : Object.fromEntries(entries);
    }
    if (root.external) state.cells = { format: 2, records: state.cells };
    return state;
  }
  async save(index: Index) {
    const rows = split(index);
    const changes: RecordChange[] = [], next = new Map(this.previous);
    for (const [id, body] of rows) {
      const old = this.previous.get(id), signature = digest(JSON.stringify(body));
      if (old?.signature === signature) continue;
      changes.push({ kind, id, body, expected: old?.version ?? null });
      next.set(id, { signature, version: 0 });
    }
    for (const [id, old] of this.previous) {
      if (rows.has(id)) continue;
      changes.push({ kind, id, body: null, expected: old.version });
      next.delete(id);
    }
    if (!changes.length) return;
    const result = await this.records.commit({ changes, events: [{ type: 'kernel.changed', subject: 'notebook' }] });
    requireThat(result.state === 'committed', 'stale', 'Notebook changed. Reopen the project and observe the original request.');
    for (const row of changes) if (row.body !== null) next.get(row.id)!.version = result.version;
    this.previous = next;
  }
}
