import { layeredSchemas } from './layered-contract.js';

// The public MCP entry and its actual tool list share one declaration. Reading
// this metadata imports no server, connection file or Agent process.
export const mcpTools = [
  { name: 'rho_index', description: 'Discover optional Rho workspace capabilities alongside your native tools. Core managed execution is chosen only when needed. Select owner or search to page authorized operations. No full schemas are loaded.', inputSchema: layeredSchemas.McpIndexInput },
  { name: 'rho_resolve', description: 'Fetch complete guidance and contracts only for selected operations. Follow whole-object pages; knownRefs reuse bodies you still hold.', inputSchema: layeredSchemas.McpResolveInput },
  { name: 'rho_call', description: 'Call one resolved authorized operation. Large replies return an immutable result reference for rho_read; never repeat a write to retrieve its output.', inputSchema: layeredSchemas.McpCallInput },
  { name: 'rho_read', description: 'Inspect a retained result by JSON pointer, page containers or text, or explicitly release it. Text offsets count UTF-16 units. Reading never invokes the original operation.', inputSchema: layeredSchemas.McpReadInput }
];

export const graphReadAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const;

export const graphReadInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: {
      type: 'string',
      enum: ['overview', 'node', 'support', 'search'],
      description: 'Read mode. Auto-inferred when omitted: nodeId->node, claimId/path->support, query->search, otherwise overview.'
    },
    nodeId: {
      type: 'string',
      maxLength: 256,
      description: 'Node ID to expand in mode=node (w, l:..., t:..., a:..., v:..., s:...).'
    },
    claimId: {
      type: 'string',
      maxLength: 256,
      description: 'Stable claim ID from project-notes.md (e.g. c:l:c2:9f3b1a04) for mode=support.'
    },
    path: {
      type: 'string',
      maxLength: 1024,
      description: 'Project-relative path or @sourceId/... path for mode=support.'
    },
    query: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: 'Chinese/English keyword, code symbol, or file substring for mode=search.'
    },
    before: {
      type: 'string',
      format: 'date-time',
      description: 'Optional ISO-8601 timestamp cutoff for historical point-in-time inspection.'
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'Maximum child items or search hits returned per page (default 50).'
    },
    cursor: {
      type: 'string',
      maxLength: 512,
      description: 'Opaque cursor token from a previous response nextCursor.'
    }
  }
};

/**
 * Cross-vendor Strict Tool Use Wire-Schema normalizer.
 * - 'standard': clean flat 8-property JSON Schema with no required properties, supporting `{}` first-hop calls.
 * - 'strict': converts all 8 flat properties to `required` with nullable scalar types (`["string", "null"]` / `["integer", "null"]`),
 *   keeping union count at 8 (<= Claude's 16-union cap), avoiding `oneOf` / `$ref` (OpenAI strict & Gemini safe).
 */
export function normalizeGraphReadWireSchema(wireMode: 'standard' | 'strict' = 'standard') {
  if (wireMode !== 'strict') return structuredClone(graphReadInputSchema);
  const props: Record<string, Record<string, unknown>> = {};
  const keys = Object.keys(graphReadInputSchema.properties) as Array<keyof typeof graphReadInputSchema.properties>;
  for (const key of keys) {
    const raw = structuredClone(graphReadInputSchema.properties[key]) as Record<string, unknown>;
    const scalarType = raw.type as string;
    delete raw.minLength;
    delete raw.format;
    if (Array.isArray(raw.enum)) {
      props[key] = { type: ['string', 'null'], enum: [...raw.enum, null], description: raw.description };
    } else {
      props[key] = { ...raw, type: [scalarType, 'null'] };
    }
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties: props,
    required: keys
  };
}

/** Normalizes strict-mode `null` or empty-string arguments back to `undefined` and auto-infers `mode`. */
export function normalizeGraphReadInput(raw: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    clean[k] = v;
  }
  if (!clean.mode) {
    if (clean.nodeId) clean.mode = 'node';
    else if (clean.claimId || clean.path) clean.mode = 'support';
    else if (clean.query) clean.mode = 'search';
  }
  return clean;
}

export function buildRhoGraphReadTool(wireMode: 'standard' | 'strict' = 'standard') {
  return {
    name: 'rho_graph_read',
    title: 'Read Project Layered Work Graph',
    description: 'Read-only progressive disclosure projection of project work lines, multi-client sessions (Claude Code, Codex, ACP, Notebook, Terminal), artifact snapshots, and project-notes claims with staleness verification. Pass {} first on project entry/handoff for overview; pass claimId or path for provenance support; pass nodeId to expand a layer; pass query for bilingual/code search.',
    annotations: graphReadAnnotations,
    inputSchema: normalizeGraphReadWireSchema(wireMode)
  };
}

export function mcpToolsForConnection(connection: { profile?: string; methods?: string[] }, wireMode: 'standard' | 'strict' = 'standard') {
  const canReadGraph = connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('graph.read');
  return canReadGraph ? [...mcpTools, buildRhoGraphReadTool(wireMode)] : mcpTools;
}

export const conditionalMcpTools = [
  { name: 'rho_graph_read', requiresMethod: 'graph.read', description: buildRhoGraphReadTool().description }
];

export const mcpEntry = {
  entry: './mcp', transport: 'stdio',
  tools: [...mcpTools, buildRhoGraphReadTool()].map(({ name, description }) => ({ name, description })),
};
