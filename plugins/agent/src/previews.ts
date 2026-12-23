import { fileMetadata } from '@rho-workspace/plugin-contracts';
import path from 'node:path';
import { now, objectSchema as obj, refSchema as ref, requireThat, text } from '@rho-workspace/plugin-contracts';

export const previewLimits = {
  maxPreviews: 24,
  defaultTtlMs: 90_000,
  maxTtlMs: 300_000,
  maxEntities: 500,
};

const idPattern = { type: 'string', pattern: '^[A-Za-z0-9._:@-]{1,128}$' };
const scalarVal = { type: ['string', 'number', 'boolean', 'null'] };
const tableFilter = obj({
  column: text,
  op: { enum: ['eq', 'neq', 'lt', 'gt', 'gte', 'lte', 'contains', 'isNull'] },
  value: scalarVal,
}, ['column', 'op']);

const previewSetInput = obj({
  previewId: idPattern,
  kind: { enum: ['upcoming-view', 'table-column', 'table-rows'] },
  // upcoming-view
  title: { type: 'string', minLength: 1, maxLength: 80 },
  statusText: { type: 'string', maxLength: 80 },
  expectedPath: { type: 'string', minLength: 1, maxLength: 4096 },
  compositionId: idPattern,
  icon: { enum: ['chart', 'table', 'file', 'code'] },
  // table-column & table-rows
  resource: ref,
  path: { type: 'string', minLength: 1, maxLength: 4096 },
  afterColumn: { type: 'string', minLength: 1, maxLength: 128 },
  columnName: { type: 'string', minLength: 1, maxLength: 128 },
  headerLabel: { type: 'string', minLength: 1, maxLength: 120 },
  description: { type: 'string', maxLength: 400 },
  mode: { enum: ['exclude', 'highlight'] },
  badgeLabel: { type: 'string', minLength: 1, maxLength: 48 },
  filter: tableFilter,
  entities: { type: 'array', minItems: 1, maxItems: previewLimits.maxEntities, items: text },
  summary: { type: 'string', maxLength: 240 },
  ttlMs: { type: 'integer', minimum: 5000, maximum: previewLimits.maxTtlMs },
}, ['previewId', 'kind']);

const previewRecordSchema = {
  type: 'object',
  properties: {
    previewId: idPattern,
    kind: { enum: ['upcoming-view', 'table-column', 'table-rows'] },
    principal: text,
    at: { type: 'string' },
    expiresAt: { type: 'string' },
  },
  required: ['previewId', 'kind', 'principal', 'at', 'expiresAt'],
  additionalProperties: true,
};

export const previewOperationContracts = {
  'workspace.preview.set': {
    inputSchema: previewSetInput,
    outputSchema: previewRecordSchema,
    requires: [],
    effect: 'metadata' as const,
  },
  'workspace.preview.clear': {
    inputSchema: obj({ previewId: idPattern }, []),
    outputSchema: obj({ cleared: { type: 'integer', minimum: 0 }, remaining: { type: 'integer', minimum: 0 } }, ['cleared', 'remaining']),
    requires: [],
    effect: 'metadata' as const,
  },
};

export interface IntentPreviewRecord {
  previewId: string;
  kind: 'upcoming-view' | 'table-column' | 'table-rows';
  principal: string;
  at: string;
  expiresAt: string;
  [key: string]: unknown;
}

/**
 * Stores explicit, TTL-bounded Agent intent previews (upcoming ghost tabs, planned table columns,
 * pending row disposition tags). Previews are strictly non-mutating declarations that expire
 * automatically so stale predictions never haunt Studio.
 */
export class PreviewStore {
  constructor(private root: string, private metadata = fileMetadata) {}
  private async file() {
    return path.join(await this.metadata.directory(this.root), 'previews.json');
  }
  async list(nowMs = Date.now()): Promise<IntentPreviewRecord[]> {
    const raw = await this.metadata.readJson<IntentPreviewRecord[]>(await this.file(), []);
    return raw.filter(p => Number.isFinite(Date.parse(p.expiresAt)) && Date.parse(p.expiresAt) > nowMs);
  }
  async set(principal: string, input: Record<string, any>): Promise<IntentPreviewRecord> {
    if (input.kind === 'table-column' || input.kind === 'table-rows') {
      requireThat(input.resource || input.path, 'invalid', 'Table previews must identify a resource or project file path.');
    }
    if (input.kind === 'table-rows') {
      requireThat(input.filter || (Array.isArray(input.entities) && input.entities.length > 0), 'invalid', 'Row disposition preview requires a filter or explicit entities.');
    }
    const nowMs = Date.now();
    const ttl = Math.max(5000, Math.min(previewLimits.maxTtlMs, Number(input.ttlMs ?? previewLimits.defaultTtlMs)));
    const active = await this.list(nowMs);
    if (input.kind === 'upcoming-view') requireThat(typeof input.title === 'string' && input.title.trim().length > 0, 'invalid', 'upcoming-view preview requires title.');
    if (input.kind === 'table-column') requireThat(typeof input.columnName === 'string' && typeof input.headerLabel === 'string', 'invalid', 'table-column preview requires columnName and headerLabel.');
    if (input.kind === 'table-rows') requireThat(typeof input.mode === 'string' && typeof input.badgeLabel === 'string', 'invalid', 'table-rows preview requires mode and badgeLabel.');
    const existing = active.find(p => p.previewId === input.previewId);
    if (existing) {
      requireThat(existing.principal === principal, 'unauthorized', 'This preview belongs to another principal.');
    }
    const rest = active.filter(p => p.previewId !== input.previewId);
    requireThat(rest.length < previewLimits.maxPreviews, 'limit', 'Active preview budget reached.', { limit: 'maxPreviews', maximum: previewLimits.maxPreviews });
    const { ttlMs: _omit, projectId: _omitProject, ...fields } = input;
    const record: IntentPreviewRecord = {
      ...fields,
      previewId: input.previewId,
      kind: input.kind,
      principal,
      at: now(),
      expiresAt: new Date(nowMs + ttl).toISOString(),
    };
    await this.metadata.atomicJson(await this.file(), [...rest, record]);
    return record;
  }
  async clear(principal: string, previewId?: string, isLocalBrowser = false): Promise<{ cleared: number; remaining: number }> {
    const active = await this.list();
    const kept = active.filter(p => {
      if (previewId) {
        if (p.previewId !== previewId) return true;
        requireThat(isLocalBrowser || p.principal === principal, 'unauthorized', 'Only the preview owner or local browser may clear this preview.');
        return false;
      }
      return p.principal !== principal;
    });
    const cleared = active.length - kept.length;
    if (cleared > 0) await this.metadata.atomicJson(await this.file(), kept);
    return { cleared, remaining: kept.length };
  }
}

/** Extracts a strictly bounded (<= 512B) sub-resource locus from an API call body/result. */
export function extractActivityLocus(method: string, body: any, result: any): Record<string, unknown> | undefined {
  if (!body || typeof body !== 'object') return undefined;
  if (method === 'document.edit' && body.documentId) {
    let lines: [number, number] | undefined;
    const edits = Array.isArray(body.edits) ? body.edits : [];
    const content = typeof result?.content === 'string' ? result.content : null;
    if (content !== null && edits.length > 0) {
      let minOffset = Infinity;
      let maxOffset = 0;
      for (const e of edits) {
        if (typeof e?.from === 'number') minOffset = Math.min(minOffset, e.from);
        if (typeof e?.from === 'number') {
          const insLen = typeof e.insert === 'string' ? e.insert.length : 0;
          maxOffset = Math.max(maxOffset, e.from + insLen);
        }
      }
      if (Number.isFinite(minOffset)) {
        const safeFrom = Math.max(0, Math.min(minOffset, content.length));
        const safeTo = Math.max(safeFrom, Math.min(maxOffset, content.length));
        let start = 1;
        for (let i = 0; i < safeFrom; i++) if (content.charCodeAt(i) === 10) start++;
        let end = start;
        for (let i = safeFrom; i < safeTo; i++) if (content.charCodeAt(i) === 10) end++;
        lines = [start, end];
      }
    }
    return { kind: 'document', documentId: body.documentId, action: 'edit', ...(lines ? { lines } : {}) };
  }
  if (method === 'document.read' && body.documentId) {
    return { kind: 'document', documentId: body.documentId, action: 'read' };
  }
  if (method === 'data.page' && body.resource?.id) {
    const out: Record<string, unknown> = {
      kind: 'table',
      resource: { id: body.resource.id, version: body.resource.version },
    };
    if (body.filter && typeof body.filter.column === 'string' && typeof body.filter.op === 'string') {
      out.filter = { column: body.filter.column, op: body.filter.op, ...(body.filter.value !== undefined ? { value: body.filter.value } : {}) };
      out.columns = [body.filter.column];
    }
    if (body.sort && typeof body.sort.column === 'string') {
      out.sort = { column: body.sort.column, direction: body.sort.direction === 'desc' ? 'desc' : 'asc' };
      if (!out.columns) out.columns = [body.sort.column];
    }
    if (typeof body.offset === 'number' && typeof body.limit === 'number') {
      const count = Array.isArray(result?.rows) ? result.rows.length : body.limit;
      out.rowRange = [body.offset, body.offset + count];
    }
    if (typeof result?.filtered === 'number') out.matchedRows = result.filtered;
    if (typeof result?.total === 'number') out.totalRows = result.total;
    return out;
  }
  if (method === 'interaction.selection.set' && body.selection?.resource?.id && Array.isArray(body.selection?.entities)) {
    return {
      kind: 'table',
      resource: body.selection.resource,
      entities: body.selection.entities.slice(0, 24),
      totalEntities: body.selection.entities.length,
    };
  }
  if ((method === 'figure.select' || method === 'figure.read') && (body.sha256 || body.path || body.cellId)) {
    return {
      kind: 'figure',
      ...(body.sha256 ? { sha256: body.sha256 } : {}),
      ...(body.path ? { path: body.path } : {}),
      ...(body.cellId ? { cellId: body.cellId, ...(body.plot !== undefined ? { plot: body.plot } : {}) } : {}),
      ...(Array.isArray(body.marks) ? { marks: body.marks.slice(0, 32), count: body.marks.length } : {}),
      ...(typeof body.note === 'string' && body.note ? { note: body.note.slice(0, 120) } : {}),
    };
  }
  if (method === 'context.create' && body.region && body.resource?.id) {
    return {
      kind: 'media',
      resource: { id: body.resource.id, version: body.resource.version },
      region: body.region,
    };
  }
  return undefined;
}
