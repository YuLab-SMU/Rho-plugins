import { readFileSync } from 'node:fs';
import { parseSkillFile } from '@rho-workspace/plugin-contracts';
import { skillPresentation, presentation, operationPresentation, viewPresentation } from './presentation.js';
import { operationContracts } from './operations.js';
import { parse, type Options as CsvOptions } from 'csv-parse/sync';
import { atomicJson, canonical, confined, digest, Fault, publicResource, requireThat, stateDirectory, validateDeclarationEnvelope as validateEnvelope, type Declaration, type Resource, type ResourceRef, type ResourceStore } from '@rho-workspace/plugin-contracts';
import type { TableFormat } from './contract.js';
const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));

const declaredSkill = (id: string, content: string, version = '1.0') => ({ id, version, content, digest: digest(content) });
export type { TableFormat } from './contract.js';
export interface TableParseNote {
  kind: 'rowname-header' | 'tab-in-csv' | 'lenient';
  headerFields: number;
  rowFields: number;
  addedColumn?: string;
  trimmedLeadingTab?: boolean;
  rawFirstHeader?: string;
  delimiter: ',' | '\t';
  relaxedQuotes?: boolean;
  quoteIssueRows?: number;
  quoteIssueLines?: number[];
  raggedRows?: number;
  raggedLines?: number[];
  minRowFields?: number;
  maxRowFields?: number;
}
export const tableLimits = { maxRows: 100000, maxPageRows: 1000, maxCachedTables: 4, maxCachedCells: 2_000_000 };
// A column a CSV leaves unnamed is named: R's write.csv() and pandas' to_csv() write row names
// or the index under an empty header, which is "row"; another unnamed column is "column N". A name
// the header already uses is not taken twice. The row reader names the header the same way.
export function csvColumnNames(header: string[]): string[] {
  const taken = new Set(header.filter(Boolean));
  return header.map((name, i) => {
    if (name) return name;
    const base = i === 0 ? 'row' : `column ${i + 1}`;
    let named = base;
    for (let k = 2; taken.has(named); k++) named = `${base} ${k}`;
    taken.add(named); return named;
  });
}
function csvParseFault(error: unknown): Fault | null {
  const err = error as { code?: unknown; lines?: unknown; column?: unknown } | null;
  const code = err?.code;
  if (typeof code !== 'string') return null;
  const loc: Record<string, unknown> = {
    code,
    ...(typeof err?.lines === 'number' && Number.isFinite(err.lines) ? { line: err.lines } : {}),
    ...(typeof err?.column === 'number' && Number.isFinite(err.column) ? { column: err.column } : {}),
  };
  switch (code) {
    case 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH':
    case 'CSV_RECORD_INCONSISTENT_COLUMNS':
      return new Fault('invalid', 'Rows have different numbers of fields. Open Text to inspect the separators and quotes.', loc);
    case 'CSV_QUOTE_NOT_CLOSED':
    case 'CSV_INVALID_CLOSING_QUOTE':
    case 'INVALID_OPENING_QUOTE':
    case 'CSV_NON_TRIMABLE_CHAR_AFTER_CLOSING_QUOTE':
      return new Fault('invalid', 'The table has inconsistent quoting. Open Text to inspect the original lines.', loc);
    case 'CSV_MAX_RECORD_SIZE':
      return new Fault('limit', 'A row exceeds the table record byte limit. Open Text to inspect the file.', { ...loc, limit: 'maxRecordBytes', maximum: 1024 * 1024 });
    default:
      return code.startsWith('CSV_')
        ? new Fault('invalid', 'The table could not be parsed as delimited text. Open Text to inspect the original lines.', loc)
        : null;
  }
}

const quoteErrorCodes = new Set([
  'CSV_QUOTE_NOT_CLOSED',
  'CSV_INVALID_CLOSING_QUOTE',
  'INVALID_OPENING_QUOTE',
  'CSV_NON_TRIMABLE_CHAR_AFTER_CLOSING_QUOTE',
]);

function parseDelimited(data: Buffer, options: CsvOptions<string[]>): string[][] {
  try { return parse(data, options); }
  catch (error) {
    const fault = csvParseFault(error);
    if (fault) throw fault;
    throw error;
  }
}

// Tolerant parser used ONLY for observed lexical CSV/TSV previews when strict
// RFC-4180 quoting fails (e.g. stray inch marks like 5" UTR or an unclosed
// quote on one row). Clean lines keep standard quoted parsing; offending lines
// are recorded with their exact 1-based line numbers for pull-based inspection.
function parseLenientQuotes(data: Buffer, delimiter: ',' | '\t', firstFault: Fault): {
  records: string[][];
  quoteIssueRows: number;
  quoteIssueLines: number[];
} {
  const firstLine = typeof firstFault.details.line === 'number' ? firstFault.details.line : undefined;
  try {
    const records = parseDelimited(data, {
      bom: true, delimiter, skip_empty_lines: true, max_record_size: 1024 * 1024,
      relax_column_count: true, relax_quotes: true,
    });
    return { records, quoteIssueRows: 1, quoteIssueLines: firstLine ? [firstLine] : [] };
  } catch (err) {
    if (!(err instanceof Fault) || !quoteErrorCodes.has(String(err.details.code ?? ''))) throw err;
  }
  // Line-by-line fallback preserves valid quoted fields on clean lines while
  // isolating only unclosed-quote lines to literal delimiter splitting.
  let text = data.toString('utf8');
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  const rawLines = text.split(/\r\n|\n|\r/);
  const records: string[][] = [];
  const quoteIssueLines: number[] = [];
  let quoteIssueRows = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (!line.length) continue;
    requireThat(Buffer.byteLength(line, 'utf8') <= 1024 * 1024, 'limit', 'A row exceeds the table record byte limit. Open Text to inspect the file.', { code: 'CSV_MAX_RECORD_SIZE', limit: 'maxRecordBytes', maximum: 1024 * 1024, line: i + 1 });
    try {
      const parsed = parse(line, { delimiter, relax_quotes: true, relax_column_count: true }) as string[][];
      if (parsed[0]) records.push(parsed[0]);
    } catch {
      quoteIssueRows++;
      if (quoteIssueLines.length < 5) quoteIssueLines.push(i + 1);
      const literal = parse(line, { delimiter, quote: false, relax_column_count: true }) as string[][];
      if (literal[0]) records.push(literal[0]);
    }
  }
  return { records, quoteIssueRows, quoteIssueLines };
}

// R's write.table(..., sep = ",") and similar matrix exports omit the header
// cell for row names (or prefix the first header with a tab, e.g. "\tKO1,KO2,..."),
// leaving N header fields above N+1 data fields. Match R's read.table() rule:
// align column 0 as the unnamed row-name column ("row") when every data row has
// exactly header.length + 1 fields.
function withLeadingRowname(header: string[], delimiter: string): string[] {
  const first = header[0] ?? '';
  const cleaned = delimiter === ',' && /^\t+\S/.test(first) ? first.replace(/^\t+/, '') : first;
  return ['', cleaned, ...header.slice(1)];
}

// The same record boundaries as data.page, including quoted newlines. A cold
// profile consumes one record at a time without retaining the parsed table.
export function visitDelimitedRecords(data: Buffer, delimiter: string, visit: (row: string[]) => void) {
  let pendingHeader: string[] | null = null;
  let expectedWidth = 0;
  parseDelimited(data, { bom: true, delimiter, skip_empty_lines: true, max_record_size: 1024 * 1024, relax_column_count: true,
    on_record: (row: string[]) => {
      if (pendingHeader === null && expectedWidth === 0) {
        pendingHeader = row;
        return null;
      }
      if (pendingHeader !== null) {
        const header = pendingHeader;
        pendingHeader = null;
        if (header.length > 0 && row.length === header.length + 1) {
          expectedWidth = row.length;
          visit(withLeadingRowname(header, delimiter));
          visit(row);
          return null;
        }
        if (row.length !== header.length) {
          throw new Fault('invalid', 'Rows have different numbers of fields. Open Text to inspect the separators and quotes.', { code: 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH' });
        }
        expectedWidth = header.length;
        visit(header);
        visit(row);
        return null;
      }
      if (row.length !== expectedWidth) {
        throw new Fault('invalid', 'Rows have different numbers of fields. Open Text to inspect the separators and quotes.', { code: 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH' });
      }
      visit(row);
      return null;
    } });
  if (pendingHeader !== null) visit(pendingHeader);
}

// Opening an observed CSV or TSV supplies a lexical view, with no guessed numeric,
// missing-value or entity semantics. The usual table reader validates all rows.
export function lexicalCsvDeclaration(data: Buffer, relative: string, maximum = 8 * 1024 * 1024): Declaration {
  requireThat(data.length <= maximum, 'limit', 'Table preview exceeds the snapshot byte limit.', { maximum });
  let encoding: 'csv' | 'tsv' = /\.(tsv|tab)$/i.test(relative) ? 'tsv' : 'csv';
  let delimiter = encoding === 'tsv' ? '\t' : ',';
  let first: string[][];
  try {
    first = parseDelimited(data, { bom: true, delimiter, skip_empty_lines: true, max_record_size: 1024 * 1024, to: 1 });
  } catch (err) {
    if (err instanceof Fault && quoteErrorCodes.has(String(err.details.code ?? ''))) {
      first = parseLenientQuotes(data, delimiter as ',' | '\t', err).records.slice(0, 1);
    } else throw err;
  }
  let second: string[] | undefined;
  try {
    second = parseDelimited(data, { bom: true, delimiter, skip_empty_lines: true, max_record_size: 1024 * 1024, relax_column_count: true, to: 2 })[1];
  } catch { /* Row 2 may be malformed; keep the header so data.page can report it and text view can open. */ }
  // A .csv file whose header has no commas but contains tabs is a tab-delimited table.
  if (encoding === 'csv' && first[0]?.length === 1 && first[0][0]!.includes('\t')) {
    try {
      const tabbed = parseDelimited(data, { bom: true, delimiter: '\t', skip_empty_lines: true, max_record_size: 1024 * 1024, relax_column_count: true, to: 2 });
      if ((tabbed[0]?.length ?? 0) > 1 && (!tabbed[1] || tabbed[1].length === tabbed[0]!.length || tabbed[1].length === tabbed[0]!.length + 1)) {
        encoding = 'tsv';
        delimiter = '\t';
        first = [tabbed[0]!];
        second = tabbed[1];
      }
    } catch { /* Keep the original csv header if tab re-parsing fails. */ }
  }
  requireThat(first[0]?.length, 'invalid', 'The file has no header row.');
  const rawHeader = first[0]!;
  const header = second && second.length === rawHeader.length + 1
    ? withLeadingRowname(rawHeader, delimiter)
    : rawHeader;
  requireThat(header.length <= 256, 'invalid', 'Table preview supports up to 256 columns. This header has ' + header.length + '.');
  const declaration: Declaration = { path: relative, kind: 'table', format: { encoding, columns: csvColumnNames(header).map(name => ({ name, type: 'string', nullValues: [] })), key: null } };
  validateTableDeclaration(declaration); return declaration;
}
export function validateTableDeclaration(d: Declaration) {
  validateEnvelope(d); requireThat(d.kind === 'table', 'invalid', 'Select a table declaration.');
    const f = d.format as TableFormat;
    requireThat(['csv', 'tsv', 'json-rows'].includes(f.encoding) && Array.isArray(f.columns) && f.columns.length > 0 && f.columns.length <= 256, 'invalid', 'Declare a supported table encoding and columns.');
    requireThat(new Set(f.columns.map(c => c.name)).size === f.columns.length && f.columns.every(c => c.name && ['string', 'number', 'boolean'].includes(c.type) && Array.isArray(c.nullValues) && c.nullValues.length <= 16 && c.nullValues.every(n => typeof n === 'string')), 'invalid', 'Column names, types and null encodings must be explicit and unique.');
    requireThat(f.key === null || f.key?.namespace && f.columns.some(c => c.name === f.key!.column && c.type === 'string'), 'invalid', 'Entity keys require a declared string column and namespace.');
}
export const declarationValidator = { kind: 'table', validate: validateTableDeclaration };
interface CachedTable {
  resource: Resource;
  rows: Record<string, any>[];
  columns: TableFormat['columns'];
  entityKey: string | null;
  namespace: string | null;
  inputs: ResourceRef[];
  cells: number;
  parseNote?: TableParseNote;
  view: { key: string; rows: Record<string, any>[] } | null;
}

class TableCache {
  private map = new Map<string, CachedTable>();
  private cells = 0;
  get(key: string) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }
  delete(key: string) {
    const prev = this.map.get(key);
    if (!prev) return;
    this.map.delete(key);
    this.cells -= prev.cells;
  }
  set(key: string, entry: CachedTable, maxTables: number, maxCells: number) {
    if (maxTables <= 0 || entry.cells > maxCells) return;
    this.delete(key);
    while (this.map.size >= maxTables || (this.map.size > 0 && this.cells + entry.cells > maxCells)) {
      const oldestKey = this.map.keys().next().value!;
      this.delete(oldestKey);
    }
    this.map.set(key, entry);
    this.cells += entry.cells;
  }
}
// Shared bounded LRU across per-request Tables instances in one service process.
// Protected resource: server heap memory; bounded by maxCachedTables (4) and maxCachedCells (2,000,000).
// Tables exceeding maxCachedCells stay readable without entering the cache; oldest entries evict first.
const sharedTableCache = new TableCache();

export class Tables {
  async anchor(ref: import('@rho-workspace/plugin-contracts').ResourceRef, entities: string[]) {
    const data = await this.loadTable(ref);
    requireThat(data.entityKey && Array.isArray(entities) && entities.length > 0 && new Set(entities).size === entities.length && entities.every(id => typeof id === 'string' && data.rows.some(row => row[data.entityKey!] === id)), 'invalid', 'Choose unique stable entity keys present in the exact table version.');
    const wanted = new Set(entities);
    return { kind: 'table', resource: ref, ...(data.resource?.path ? { path: data.resource.path } : {}), namespace: data.namespace, entityKey: data.entityKey, rows: data.rows.filter(row => wanted.has(row[data.entityKey!])) };
  }
  limits: typeof tableLimits;
  private cache: TableCache;
  constructor(public files: Pick<ResourceStore, 'root' | 'bytes' | 'resolve' | 'register'>, limits: Partial<typeof tableLimits> = {}) {
    this.limits = { ...tableLimits, ...limits };
    const customCache = limits.maxCachedTables !== undefined || limits.maxCachedCells !== undefined;
    this.cache = customCache ? new TableCache() : sharedTableCache;
  }
  private async loadTable(ref: ResourceRef): Promise<CachedTable> {
    const cacheKey = `${this.files.root}\0${ref.id}@${ref.version}`;
    const hit = this.cache.get(cacheKey);
    if (hit) {
      // Re-verify immutable disk bytes & inputs on the caller's store so external modifications still report stale.
      try {
        const resolved = await this.files.resolve(ref);
        for (const input of hit.inputs) await this.files.resolve(input);
        hit.resource = resolved;
      } catch (error) {
        this.cache.delete(cacheKey);
        throw error;
      }
      return hit;
    }
    const { r, data } = await this.files.bytes(ref);
    requireThat(r.kind === 'table' && typeof r.format === 'object', 'unavailable', 'Typed reads require an explicit table declaration. Historical bytes remain readable.');
    const f = r.format as TableFormat;
    validateTableDeclaration({ path: r.path, kind: 'table', format: f });
    let activeCols = f.columns, colCount = activeCols.length;
    let nullSets = activeCols.map(c => c.nullValues.length ? new Set(c.nullValues) : null);
    let rows: Record<string, any>[];
    let inputs: ResourceRef[] = [];
    let parseNote: TableParseNote | undefined;
    if (f.encoding === 'json-rows') {
      let parsed: any;
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
      catch { throw new Fault('invalid', 'Invalid declared JSON rows.'); }
      requireThat(Array.isArray(parsed.rows) && (!parsed.inputs || Array.isArray(parsed.inputs) && parsed.inputs.length <= 2), 'invalid', 'Invalid declared JSON rows.');
      inputs = parsed.inputs ?? [];
      for (const input of inputs) await this.files.resolve(input);
      rows = parsed.rows;
      requireThat(rows.length <= this.limits.maxRows, 'limit', 'Table exceeds the row reader budget.', { limit: 'maxRows' });
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        requireThat(row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).length === colCount, 'condition', 'Rows violate the declared table schema.');
        for (let j = 0; j < colCount; j++) {
          const c = activeCols[j]!;
          requireThat(Object.prototype.hasOwnProperty.call(row, c.name), 'condition', 'Rows violate the declared table schema.');
          const v = row[c.name];
          requireThat(v === null || (typeof v === c.type && (c.type !== 'number' || Number.isFinite(v))), 'condition', 'Rows violate the declared table schema.');
        }
      }
    } else {
      const delimiter: ',' | '\t' = f.encoding === 'tsv' ? '\t' : ',';
      const isObservedLexical = r.provenance?.source === 'captured-observation'
        && f.key === null
        && activeCols.every(c => c.type === 'string' && c.nullValues.length === 0);
      let records: string[][];
      let relaxedQuotes = false;
      let quoteIssueRows = 0;
      let quoteIssueLines: number[] = [];
      try {
        records = parseDelimited(data, { bom: true, delimiter, skip_empty_lines: true, max_record_size: 1024 * 1024, relax_column_count: true });
      } catch (err) {
        if (isObservedLexical && err instanceof Fault && quoteErrorCodes.has(String(err.details.code ?? ''))) {
          const lenient = parseLenientQuotes(data, delimiter, err);
          records = lenient.records;
          relaxedQuotes = true;
          quoteIssueRows = lenient.quoteIssueRows;
          quoteIssueLines = lenient.quoteIssueLines;
        } else throw err;
      }
      const header = records.shift() ?? [];
      const hasRownameHeader = records.length > 0 && header.length > 0
        && records[0]!.length === header.length + 1
        && records.every(row => row.length === header.length + 1);
      const expectedRowWidth = hasRownameHeader ? header.length + 1 : header.length;
      let raggedRows = 0;
      const raggedLines: number[] = [];
      let minRowFields = expectedRowWidth;
      let maxRowFields = expectedRowWidth;
      if (!hasRownameHeader) {
        for (let i = 0; i < records.length; i++) {
          const len = records[i]!.length;
          if (len < minRowFields) minRowFields = len;
          if (len > maxRowFields) maxRowFields = len;
          if (len !== expectedRowWidth) {
            raggedRows++;
            if (raggedLines.length < 5) raggedLines.push(i + 2);
          }
        }
        if (raggedRows > 0 && !isObservedLexical) {
          const badIdx = raggedLines[0]! - 2;
          throw new Fault('invalid', 'Rows have different numbers of fields. Open Text to inspect the separators and quotes.', {
            code: 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH',
            row: badIdx + 1,
            line: badIdx + 2,
            expectedFields: expectedRowWidth,
            actualFields: records[badIdx]!.length,
          });
        }
      }
      const rawNamedHeader = csvColumnNames(header);
      const namedHeader = hasRownameHeader ? csvColumnNames(withLeadingRowname(header, delimiter)) : rawNamedHeader;
      const matches = (names: string[]) => names.length === colCount && names.every((name, idx) => name === activeCols[idx]!.name);
      if (isObservedLexical) {
        const widest = Math.max(namedHeader.length, maxRowFields);
        requireThat(widest <= 256, 'limit', 'Table preview supports up to 256 columns. This file has ' + widest + ' fields on a row.', { limit: 'maxColumns', maximum: 256 });
        if (widest > namedHeader.length || (hasRownameHeader && !matches(namedHeader) && matches(rawNamedHeader)) || (relaxedQuotes && !matches(namedHeader))) {
          const paddedHeader = widest > header.length
            ? [...(hasRownameHeader ? withLeadingRowname(header, delimiter) : header), ...Array.from({ length: widest - namedHeader.length }, () => '')]
            : (hasRownameHeader ? withLeadingRowname(header, delimiter) : header);
          const expandedNames = csvColumnNames(paddedHeader);
          activeCols = expandedNames.map(name => ({ name, type: 'string' as const, nullValues: [] }));
          colCount = activeCols.length;
          nullSets = activeCols.map(() => null);
        } else {
          requireThat(matches(namedHeader), 'condition', 'Table headers do not match the declared columns.');
        }
      } else {
        requireThat(matches(namedHeader), 'condition', 'Table headers do not match the declared columns.');
      }
      const originalPath = String((r.provenance as { originalPath?: string } | undefined)?.originalPath ?? r.path ?? '');
      const tabInCsv = f.encoding === 'tsv' && /\.csv$/i.test(originalPath);
      const trimmedLeadingTab = hasRownameHeader && delimiter === ',' && /^\t+\S/.test(header[0] ?? '');
      if (relaxedQuotes || raggedRows > 0) {
        parseNote = {
          kind: 'lenient',
          headerFields: header.length,
          rowFields: colCount,
          ...(hasRownameHeader && namedHeader[0] ? { addedColumn: namedHeader[0] } : {}),
          ...(trimmedLeadingTab ? { trimmedLeadingTab: true, rawFirstHeader: header[0] } : {}),
          delimiter,
          ...(relaxedQuotes ? { relaxedQuotes: true, quoteIssueRows, ...(quoteIssueLines.length ? { quoteIssueLines } : {}) } : {}),
          ...(raggedRows > 0 ? { raggedRows, raggedLines, minRowFields, maxRowFields } : {}),
        };
      } else if (hasRownameHeader || tabInCsv) {
        parseNote = {
          kind: hasRownameHeader ? 'rowname-header' : 'tab-in-csv',
          headerFields: header.length,
          rowFields: expectedRowWidth,
          ...(hasRownameHeader && namedHeader[0] ? { addedColumn: namedHeader[0] } : {}),
          ...(trimmedLeadingTab ? { trimmedLeadingTab: true, rawFirstHeader: header[0] } : {}),
          delimiter,
        };
      }
      requireThat(records.length <= this.limits.maxRows, 'limit', 'Table exceeds the row reader budget.', { limit: 'maxRows' });
      rows = new Array(records.length);
      for (let i = 0; i < records.length; i++) {
        const values = records[i]!;
        if (!isObservedLexical) requireThat(values.length === colCount, 'condition', 'Rows violate the declared table schema.');
        const row: Record<string, any> = {};
        for (let j = 0; j < colCount; j++) {
          const c = activeCols[j]!, value = values[j] ?? '', nulls = nullSets[j];
          if (nulls?.has(value)) { row[c.name] = null; continue; }
          if (c.type === 'number') {
            const num = value.trim() === '' ? NaN : Number(value);
            requireThat(Number.isFinite(num), 'condition', 'A table value violates its declared numeric type.', { column: c.name });
            row[c.name] = num;
          } else if (c.type === 'boolean') {
            requireThat(value === 'TRUE' || value === 'FALSE' || value === 'true' || value === 'false', 'condition', 'A table value violates its declared boolean type.', { column: c.name });
            row[c.name] = value === 'true' || value === 'TRUE';
          } else {
            row[c.name] = value;
          }
        }
        rows[i] = row;
      }
    }
    if (f.key) {
      const keyCol = f.key.column, seen = new Set<string>();
      for (let i = 0; i < rows.length; i++) {
        const id = rows[i]![keyCol];
        requireThat(typeof id === 'string' && id.length > 0 && !seen.has(id), 'condition', 'Declared entity keys must be nonempty and unique.');
        seen.add(id);
      }
    }
    const entry: CachedTable = { resource: r, rows, columns: activeCols, entityKey: f.key?.column ?? null, namespace: f.key?.namespace ?? null, inputs, cells: rows.length * colCount, ...(parseNote ? { parseNote } : {}), view: null };
    this.cache.set(cacheKey, entry, this.limits.maxCachedTables, this.limits.maxCachedCells);
    return entry;
  }
  async rows(ref: ResourceRef): Promise<{ resource: Resource; rows: Record<string, any>[]; columns: TableFormat['columns']; entityKey: string | null; namespace: string | null }> {
    const entry = await this.loadTable(ref);
    return { resource: entry.resource, rows: [...entry.rows], columns: entry.columns, entityKey: entry.entityKey, namespace: entry.namespace };
  }
  async page(ref: ResourceRef, offset = 0, limit = 50, sort?: any, filter?: any) {
    const pageOffset = offset ?? 0;
    const pageLimit = limit ?? 50;
    requireThat(Number.isSafeInteger(pageOffset) && pageOffset >= 0 && Number.isSafeInteger(pageLimit) && pageLimit > 0 && pageLimit <= this.limits.maxPageRows, 'limit', 'Table page exceeds the row budget.', { limit: 'maxPageRows', maximum: this.limits.maxPageRows });
    const table = await this.loadTable(ref);
    if (filter) {
      const col = table.columns.find(c => c.name === filter.column);
      requireThat(col, 'invalid', 'Filter column is unavailable.');
      if (filter.op === 'contains') {
        requireThat(col.type === 'string' && typeof filter.value === 'string', 'invalid', 'Contains filters require a text column and string value.');
      } else if (['lt', 'gt'].includes(filter.op)) {
        const numericTarget = typeof filter.value === 'number' && Number.isFinite(filter.value) ? filter.value : NaN;
        const lexicalNumeric = col.type === 'string' && table.rows.some(r => {
          const v = r[col.name];
          return typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v));
        });
        requireThat((col.type === 'number' || lexicalNumeric) && Number.isFinite(numericTarget), 'invalid', 'Ordered filters require a numeric column and value.');
      } else {
        requireThat(filter.op === 'isNull' || filter.value === null || typeof filter.value === col.type, 'invalid', 'Filter value does not match the column type.');
      }
    }
    if (sort) requireThat(table.columns.some(c => c.name === sort.column), 'invalid', 'Sort column is unavailable.');
    let rows: Record<string, any>[];
    if (!filter && !sort) {
      rows = table.rows;
    } else {
      const viewKey = JSON.stringify([filter ?? null, sort ?? null]);
      if (table.view?.key === viewKey) {
        rows = table.view.rows;
      } else {
        rows = table.rows;
        if (filter) {
          const name = filter.column;
          const col = table.columns.find(c => c.name === name)!;
          if (filter.op === 'isNull') {
            rows = rows.filter(r => r[name] === null || r[name] === '');
          } else if (filter.op === 'contains') {
            const needle = String(filter.value ?? '').toLowerCase();
            rows = rows.filter(r => typeof r[name] === 'string' && r[name].toLowerCase().includes(needle));
          } else if (filter.op === 'eq') {
            rows = rows.filter(r => r[name] === filter.value);
          } else {
            const target = typeof filter.value === 'number' ? filter.value : Number(filter.value);
            rows = rows.filter(r => {
              const raw = r[name];
              if (raw === null || raw === undefined || raw === '') return false;
              const num = col.type === 'number' ? raw : Number(String(raw).trim());
              if (typeof num !== 'number' || !Number.isFinite(num)) return false;
              return filter.op === 'lt' ? num < target : num > target;
            });
          }
        }
        if (sort) {
          const name = sort.column, dir = sort.direction === 'desc' ? -1 : 1, keyCol = table.entityKey;
          const col = table.columns.find(c => c.name === name);
          const numericLexical = col?.type === 'string' && rows.length > 0 && rows.every(r => {
            const v = r[name];
            if (v === null || v === undefined || v === '') return true;
            return typeof v === 'string' && Number.isFinite(Number(v.trim()));
          });
          rows = [...rows].sort((a, b) => {
            const x = a[name], y = b[name];
            const xNull = x === null || x === undefined || (numericLexical && x === '');
            const yNull = y === null || y === undefined || (numericLexical && y === '');
            if (xNull || yNull) {
              if (xNull === yNull) return keyCol ? String(a[keyCol]).localeCompare(String(b[keyCol])) : 0;
              return xNull ? 1 : -1;
            }
            const nx = numericLexical ? Number(String(x).trim()) : x;
            const ny = numericLexical ? Number(String(y).trim()) : y;
            const cmp = nx === ny ? 0 : nx < ny ? -1 : 1;
            if (cmp !== 0) return cmp * dir;
            return keyCol ? String(a[keyCol]).localeCompare(String(b[keyCol])) : 0;
          });
        }
        table.view = { key: viewKey, rows };
      }
    }
    return { resource: publicResource(table.resource), columns: table.columns, total: table.rows.length, filtered: rows.length, offset: pageOffset, nextOffset: Math.min(rows.length, pageOffset + pageLimit), more: pageOffset + pageLimit < rows.length, rows: rows.slice(pageOffset, pageOffset + pageLimit), entityKey: table.entityKey, namespace: table.namespace, ...(table.parseNote ? { parseNote: table.parseNote } : {}) };
  }
  async compare(left: ResourceRef, right: ResourceRef, options: { leftKey: string; rightKey: string; leftNamespace: string; rightNamespace: string; mapping: 'equal-string'; leftField?: string; rightField?: string; fields?: Array<{ leftField: string; rightField: string }>; join: 'left' | 'inner' | 'full' }) {
    const a = await this.loadTable(left), b = await this.loadTable(right);
    requireThat(options.mapping === 'equal-string' && a.entityKey && b.entityKey && a.entityKey === options.leftKey && b.entityKey === options.rightKey && a.namespace === options.leftNamespace && b.namespace === options.rightNamespace, 'condition', 'Comparison requires explicit keys and the current input namespaces.');
    const fields = options.fields ?? [{ leftField: options.leftField!, rightField: options.rightField! }];
    requireThat(fields.length > 0 && fields.length <= 16 && new Set(fields.map(f => JSON.stringify([f.leftField, f.rightField]))).size === fields.length, 'invalid', 'Select one to sixteen distinct numeric field pairs.');
    requireThat(['left', 'inner', 'full'].includes(options.join) && fields.every(f => a.columns.some(c => c.name === f.leftField && c.type === 'number') && b.columns.some(c => c.name === f.rightField && c.type === 'number')), 'invalid', 'Declare a supported join and numeric comparison fields.');
    const ar = new Map(a.rows.map(r => [r[a.entityKey!], r])), br = new Map(b.rows.map(r => [r[b.entityKey!], r]));
    const keys = options.join === 'full' ? [...new Set([...ar.keys(), ...br.keys()])] : [...ar.keys()].filter(k => options.join !== 'inner' || br.has(k));
    requireThat(keys.length <= this.limits.maxRows, 'limit', 'Comparison output exceeds the row budget.', { limit: 'maxRows' });
    const rows = keys.map(key => {
      if (!options.fields) return { key, x: ar.get(key)?.[options.leftField!] ?? null, y: br.get(key)?.[options.rightField!] ?? null };
      const row: Record<string, any> = { key, left_present: ar.has(key), right_present: br.has(key), changed: ar.has(key) !== br.has(key) };
      fields.forEach((f, i) => { const x = ar.get(key)?.[f.leftField] ?? null, y = br.get(key)?.[f.rightField] ?? null;
        row['before_' + i] = x; row['after_' + i] = y; row['delta_' + i] = x !== null && y !== null ? y - x : null;
        requireThat(row['delta_' + i] === null || Number.isFinite(row['delta_' + i]), 'condition', 'A numeric difference exceeds the finite numeric range.', { key, field: f.leftField });
        row.changed ||= x !== y;
      }); return row;
    });
    const key = digest(canonical([left, right, options]));
    const relative = '.rho/plugins/comparisons/' + key + '.json';
    await stateDirectory(this.files.root, '.rho/plugins/comparisons');
    await atomicJson(await confined(this.files.root, relative, true), { inputs: [left, right], rows });
    const format: TableFormat = { encoding: 'json-rows', columns: options.fields ? [{ name: 'key', type: 'string', nullValues: [] }, ...['left_present', 'right_present', 'changed'].map(name => ({ name, type: 'boolean' as const, nullValues: [] })), ...fields.flatMap((_, i) => ['before_', 'after_', 'delta_'].map(n => ({ name: n + i, type: 'number' as const, nullValues: [] })))] : [{ name: 'key', type: 'string', nullValues: [] }, { name: 'x', type: 'number', nullValues: [] }, { name: 'y', type: 'number', nullValues: [] }], key: { column: 'key', namespace: 'comparison:' + key } };
    return publicResource(await this.files.register(relative, { operationId: 'comparison:' + key, inputs: [left, right], transform: options, sources: [a.resource.provenance, b.resource.provenance] }, 'available', { total: rows.length, missingX: rows.filter(r => (r as any).x === null).length, missingY: rows.filter(r => (r as any).y === null).length, ...(options.fields ? { changed: rows.filter(r => (r as any).changed).length, added: keys.filter(k => !ar.has(k)).length, removed: keys.filter(k => !br.has(k)).length } : {}) }, { path: relative, kind: 'table', format }));
  }
}
const tablesSkillContent = readSkillFile(new URL('../skills/tables-workspace/SKILL.md', import.meta.url)).body;
const tablesSkill = {
  ...declaredSkill('tables.workspace', tablesSkillContent, '1.1'),
  intent: 'Page and compare a typed table without inventing identity from row order.',
  requires: ['resource.register', 'data.page', 'data.compare'],
  example: {
    method: 'data.page',
    input: { resource: { id: '4702434457c0465d6dfbb54793b62d327c9aa4f419be2f5fc6cf92c6918eeaf1', version: '3f9d2b0e1a4c5f6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5' }, offset: 0, limit: 50, sort: { column: 'score', direction: 'desc' } }
  },
  failureRecipes: [
    { kind: 'stale', message: 'Resource version changed.', next: 'Register or re-read the current version; save the new {id, version} before paging again.' },
    { kind: 'limit', message: 'Page size exceeds the configured limit.', next: 'Ask for fewer rows; the earlier rows stay readable.' },
    { kind: 'invalid', message: 'Filter or sort names an unknown column.', next: 'Use a declared column name from the registration, not a positional index.' },
    { kind: 'condition', message: 'Compare needs two keyed tables in declared namespaces.', next: 'Declare a key column and namespace at registration before comparing.' }
  ],
  verify: { command: 'npm run test:tables', description: 'Declared types keep leading zeros and literal NA, joins retain nulls, namespaces and both input versions, and unkeyed tables never fabricate keys.' }
};
export const plugin = { entryVersion: '1.0', id: 'tables', package: '@rho-workspace/plugin-tables', version: '0.5.4', requires: ['files'], capabilities: ['tables'], presentation,
  operations: Object.entries(operationContracts).map(([method, contract]) => ({ method, presentation: operationPresentation[method as keyof typeof operationPresentation], version: '2.0' as const, ...structuredClone(contract), requires: [...contract.requires] })), skills: [{ ...tablesSkill, presentation: skillPresentation }],
  components: [{ id: 'rho.table', version: '0.2.0', owner: 'rho-plugins.table', bindings: { data: 'table' }, ui: './ui', presentation: viewPresentation, propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', minLength: 1 } }, required: ['title'] } }] };
