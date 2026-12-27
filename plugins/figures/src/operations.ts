import { objectSchema as obj, text } from '@rho-workspace/plugin-contracts';

// Owner business contracts. Application project/authentication fields are separate.
// A figure is named by the Notebook cell that drew it and the plot's number in that cell, or, for a
// plot a cell saved to a project file (ggsave), by the file: its path, read as it is now, or the
// SHA-256 of its bytes. A mark is "L.M": layer L of the figure, built row M of that layer, both
// counted from 0.
const cellId = { type: 'string', pattern: '^k-[a-f0-9]{16}$' };
const page = { type: 'integer', minimum: 1 };
const plot = { type: 'integer', minimum: 1, maximum: 64 };
const filePath = { type: 'string', minLength: 1, maxLength: 512 };
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
export const occurrenceId = { type: 'string', pattern: '^fo-[a-f0-9]{24}$' };
export const revision = { type: 'string', pattern: '^fr-[a-f0-9]{32}$' };
const mark = { type: 'string', pattern: '^\\d{1,4}\\.\\d{1,7}$' };
export const selectionId = { type: 'string', pattern: '^f-[a-f0-9]{16}$' };
const changeId = { type: 'string', pattern: '^[A-Za-z0-9._:@-]{1,128}$' };
const cell = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] };
const where = obj({ column: { type: 'string', minLength: 1, maxLength: 256 }, op: { enum: ['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'in', 'contains'] }, value: { anyOf: [cell, { type: 'array', items: cell, maxItems: 500 }] }, layer: { type: 'integer', minimum: 0 } }, ['column', 'op', 'value']);
export const selectionSchema = obj({
  selectionId, revision, occurrenceId, cellId, plot, path: filePath, sha256, page, digest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, by: text, at: text, changeId, note: { type: 'string' },
  count: { type: 'integer', minimum: 0 }, layers: { type: 'array', items: obj({ layer: { type: 'integer', minimum: 0 }, geom: { type: 'string' }, marks: { type: 'integer', minimum: 0 } }) },
  marks: { type: 'array', items: mark },
}, ['selectionId', 'digest', 'by', 'at', 'changeId', 'note', 'count', 'layers']);

export const operationContracts = {
  // summary (the default) says what was drawn; view adds the whole record a page draws from;
  // selections reads only the kept selections, with their marks.
  // marks, selection or where name marks whose rows to return, at most limit of them.
  'figure.read': {
    inputSchema: obj({ revision, cellId, plot, path: filePath, sha256, page, form: { enum: ['summary', 'view', 'selections', 'probe'] }, marks: { type: 'array', items: mark, maxItems: 5000 }, selection: selectionId,
      where: { type: 'array', items: where, minItems: 1, maxItems: 8 }, limit: { type: 'integer', minimum: 1, maximum: 500 } }, []),
    outputSchema: obj({ found: { type: 'boolean' }, figure: { type: 'object' }, summary: { type: 'object' }, record: { type: 'object' }, selections: { type: 'array', items: selectionSchema },
      rows: { type: 'array', items: { type: 'object' } }, rowsTotal: { type: 'integer', minimum: 0 }, matched: { type: 'object' } }, ['figure', 'selections']),
    requires: [] as string[], effect: 'read' as const,
  },
  // Keeps a set of marks with a note, by whoever chose them: the person's selection that goes with a
  // message, or the marks an Agent points the person to. It changes neither the plot nor its data.
  'figure.select': {
    inputSchema: obj({ revision, cellId, plot, path: filePath, sha256, page, marks: { type: 'array', items: mark, minItems: 1, maxItems: 5000 }, note: { type: 'string', maxLength: 500 }, changeId }, ['marks', 'changeId']),
    outputSchema: obj({ selection: selectionSchema }),
    requires: [] as string[], effect: 'metadata' as const,
  },
};
