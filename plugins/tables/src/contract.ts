// Pure table schemas and focus/sort view helpers; no runtime, Node, or DOM imports
// so both headless contract checks and browser preview consumers can import this entry directly.
const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const text = { type: 'string', minLength: 1 };

export interface Column { name: string; type: 'string' | 'number' | 'boolean'; nullValues: string[] }
export interface TableFormat { encoding: 'csv' | 'tsv' | 'json-rows'; columns: Column[]; key: { column: string; namespace: string } | null }
export const columnSchema = obj({ name: text, type: { enum: ['string', 'number', 'boolean'] }, nullValues: { type: 'array', items: { type: 'string' }, maxItems: 16 } });
export const tableFormatSchema = obj({ encoding: { enum: ['csv', 'tsv', 'json-rows'] }, columns: { type: 'array', items: columnSchema, minItems: 1, maxItems: 256 }, key: { anyOf: [obj({ column: text, namespace: text }), { type: 'null' }] } });
export const declarationSchema = obj({ path: text, kind: { const: 'table' }, format: tableFormatSchema });

// Protected resource: table view layout, preview serialization, and column projection budget.
// Entries past maxColumns or names longer than maxColumnNameChars are dropped non-destructively.
export const focusColumnsLimits = {
  maxColumns: 256,
  maxColumnNameChars: 256,
} as const;

export interface TableSortSpec {
  column: string;
  direction: 'asc' | 'desc';
}

export interface FocusColumnsResolution {
  active: boolean;
  visibleColumns: string[];
  focusedCount: number;
  totalCount: number;
  missingColumns: string[];
  fallbackToAll: boolean;
}

export interface SortScopeResolution {
  applied: TableSortSpec | null;
  missingColumn: boolean;
  sampleOnly: boolean;
}

export interface TableViewPropsDescriptor {
  title?: string;
  focusColumns?: string[];
  sort?: TableSortSpec | null;
}

export const tableSortSchema = obj({
  column: { type: 'string', minLength: 1, maxLength: focusColumnsLimits.maxColumnNameChars },
  direction: { enum: ['asc', 'desc'] },
});

export const focusColumnsSchema = {
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: focusColumnsLimits.maxColumnNameChars },
  maxItems: focusColumnsLimits.maxColumns,
  uniqueItems: true,
};

// Backward-compatible view props schema for rho.table: `title` remains the only required property,
// while `focusColumns` and `sort` are optional non-destructive presentation controls.
export const tableViewPropsSchema = obj(
  {
    title: text,
    focusColumns: focusColumnsSchema,
    sort: { anyOf: [tableSortSchema, { type: 'null' }] },
  },
  ['title'],
);

export function normalizeFocusColumns(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > focusColumnsLimits.maxColumnNameChars) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= focusColumnsLimits.maxColumns) break;
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeTableSort(input: unknown): TableSortSpec | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const candidate = input as Record<string, unknown>;
  if (typeof candidate.column !== 'string') return undefined;
  const column = candidate.column.trim();
  if (!column || column.length > focusColumnsLimits.maxColumnNameChars) return undefined;
  if (candidate.direction !== 'asc' && candidate.direction !== 'desc') return undefined;
  return { column, direction: candidate.direction };
}

export function resolveFocusColumns(
  allColumns: readonly string[],
  requested?: readonly string[],
): FocusColumnsResolution {
  const all = [...allColumns];
  const totalCount = all.length;
  const normalized = normalizeFocusColumns(requested);
  if (!normalized) {
    return {
      active: false,
      visibleColumns: all,
      focusedCount: 0,
      totalCount,
      missingColumns: [],
      fallbackToAll: false,
    };
  }
  const available = new Set(all);
  const matched: string[] = [];
  const missingColumns: string[] = [];
  for (const name of normalized) {
    if (available.has(name)) matched.push(name);
    else missingColumns.push(name);
  }
  if (matched.length === 0) {
    return {
      active: false,
      visibleColumns: all,
      focusedCount: 0,
      totalCount,
      missingColumns,
      fallbackToAll: true,
    };
  }
  return {
    active: true,
    visibleColumns: matched,
    focusedCount: matched.length,
    totalCount,
    missingColumns,
    fallbackToAll: false,
  };
}

// Evaluates whether a requested sort applies to the current table schema and whether
// the active view only holds a partial sample page (preventing page-local sorts from
// being presented as full-table sorts).
export function resolveSortScope(
  sort: TableSortSpec | undefined,
  allColumns: readonly string[],
  isSamplePageOnly: boolean,
): SortScopeResolution {
  const normalized = normalizeTableSort(sort);
  if (!normalized) {
    return { applied: null, missingColumn: false, sampleOnly: false };
  }
  if (!allColumns.includes(normalized.column)) {
    return { applied: null, missingColumn: true, sampleOnly: false };
  }
  return {
    applied: normalized,
    missingColumn: false,
    sampleOnly: Boolean(isSamplePageOnly),
  };
}

export function focusColumnsEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  const na = normalizeFocusColumns(a);
  const nb = normalizeFocusColumns(b);
  if (!na && !nb) return true;
  if (!na || !nb || na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i++) {
    if (na[i] !== nb[i]) return false;
  }
  return true;
}

export function tableSortEqual(
  a: TableSortSpec | null | undefined,
  b: TableSortSpec | null | undefined,
): boolean {
  const na = normalizeTableSort(a);
  const nb = normalizeTableSort(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return na.column === nb.column && na.direction === nb.direction;
}

export function focusViewCacheKey(
  focusColumns?: readonly string[] | null,
  sort?: TableSortSpec | null,
): string {
  return JSON.stringify({
    focusColumns: normalizeFocusColumns(focusColumns) ?? null,
    sort: normalizeTableSort(sort) ?? null,
  });
}

// Exact DOM coverage profile. It reports renderer evidence, not human perception.
export const tableDomCoverageSchema = {
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "kind": {
      "const": "table-dom"
    },
    "resource": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "id": {
          "type": "string",
          "minLength": 1
        },
        "version": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$"
        }
      },
      "required": [
        "id",
        "version"
      ]
    },
    "query": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "offset": {
          "type": "integer",
          "minimum": 0
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 1000
        },
        "sort": {
          "anyOf": [
            {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "column": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 128
                },
                "direction": {
                  "enum": [
                    "asc",
                    "desc"
                  ]
                }
              },
              "required": [
                "column",
                "direction"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "filter": {
          "anyOf": [
            {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "column": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 128
                },
                "op": {
                  "enum": [
                    "eq",
                    "lt",
                    "gt",
                    "isNull"
                  ]
                },
                "value": {
                  "type": [
                    "string",
                    "number",
                    "boolean",
                    "null"
                  ]
                }
              },
              "required": [
                "column",
                "op"
              ]
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "offset",
        "limit",
        "sort",
        "filter"
      ]
    },
    "loadedRows": {
      "type": "integer",
      "minimum": 0
    },
    "visibleRows": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "entityKey": {
            "type": "string",
            "minLength": 1,
            "maxLength": 128
          },
          "columns": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "maxItems": 256,
            "minItems": 1
          }
        },
        "required": [
          "entityKey",
          "columns"
        ]
      },
      "maxItems": 1000,
      "minItems": 0
    },
    "namespace": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128
    },
    "rowValuesDigest": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "documentVisible": {
      "type": "boolean"
    },
    "panelWithinViewport": {
      "type": "boolean"
    },
    "keyCellsWithinViewport": {
      "type": "boolean"
    },
    "framesAfterData": {
      "type": "integer",
      "minimum": 2,
      "maximum": 10
    },
    "occlusion": {
      "enum": [
        "not-verified",
        "element-hit-tested"
      ]
    }
  },
  "required": [
    "kind",
    "resource",
    "query",
    "loadedRows",
    "visibleRows",
    "namespace",
    "rowValuesDigest",
    "documentVisible",
    "panelWithinViewport",
    "keyCellsWithinViewport",
    "framesAfterData",
    "occlusion"
  ]
};
