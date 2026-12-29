import { layeredSchemas } from './layered-contract.js';

// The public MCP entry and its actual tool list share one declaration. Reading
// this metadata imports no server, connection file or Agent process.
export const mcpTools = [
  { name: 'rho_index', description: 'List authorized Rho ops by owner/search (or query); returns catalogRef & contractRefs.', inputSchema: layeredSchemas.McpIndexInput },
  { name: 'rho_resolve', description: 'Fetch contracts for selected ops; knownRefs skip cached.', inputSchema: layeredSchemas.McpResolveInput },
  { name: 'rho_call', description: 'Call an authorized Rho op by operation & input (auto-resolves contract); never repeat a write.', inputSchema: layeredSchemas.McpCallInput },
  { name: 'rho_read', description: 'Read a retained result ref by JSON pointer/offset or release it.', inputSchema: layeredSchemas.McpReadInput }
];

export const graphReadAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const;

export const visualReadAnnotations = graphReadAnnotations;

export const visualReadInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { type: 'string', enum: ['both', 'shot', 'tree', 'scan'] },
    preset: { type: 'string', enum: ['delta', 'integrity', 'gallery', 'empathy'] },
    targets: { type: 'array', items: { type: 'string' } },
    target: { type: 'string', enum: ['live', 'headless', 'node'] },
    page: { type: 'string' },
    workspace: { type: 'string' },
    view: { type: 'string' },
    panel: { type: 'string', enum: ['none', 'agent', 'notes'] },
    chrome: { type: 'string', enum: ['full', 'stage'] },
    lines: { type: 'string' },
    note: { type: 'string' },
    format: { type: 'string', enum: ['webp', 'png'] },
    maxWidth: { type: 'integer' },
    includeImage: { type: 'boolean' }
  }
};

export function normalizeVisualReadWireSchema(wireMode: 'standard' | 'strict' = 'standard') {
  if (wireMode !== 'strict') return structuredClone(visualReadInputSchema);
  const props: Record<string, Record<string, unknown>> = {};
  const keys = Object.keys(visualReadInputSchema.properties) as Array<keyof typeof visualReadInputSchema.properties>;
  for (const key of keys) {
    const raw = structuredClone(visualReadInputSchema.properties[key]) as Record<string, unknown>;
    const scalarType = raw.type as string;
    if (Array.isArray(raw.enum)) {
      props[key] = { type: ['string', 'null'], enum: [...raw.enum, null] };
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

export function normalizeVisualReadInput(raw: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    clean[k] = v;
  }
  if (typeof clean.note === 'string') {
    const trimmed = clean.note.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 256);
    if (trimmed) clean.note = trimmed;
    else delete clean.note;
  }
  const hasScanOnlyParam = Boolean(clean.preset || (Array.isArray(clean.targets) && clean.targets.length > 0));
  const hasUiTargetParam = Boolean(clean.page || clean.workspace || clean.view || clean.chrome || clean.lines);
  if (hasScanOnlyParam) {
    if (!clean.mode) {
      clean.mode = 'scan';
    } else if (clean.mode !== 'scan' && !hasUiTargetParam) {
      clean.mode = 'scan';
      delete clean.panel;
    }
  }
  if (!clean.page && clean.workspace) {
    clean.page = 'studio';
  }
  return clean;
}

export function buildRhoVisualReadTool(wireMode: 'standard' | 'strict' = 'standard') {
  return {
    name: 'rho_visual_read',
    title: 'Visual Lens',
    description: 'Read-only visual lens: mode="scan" (delta|integrity|gallery|empathy) sheet; "tree" or default WebUI.',
    annotations: visualReadAnnotations,
    inputSchema: normalizeVisualReadWireSchema(wireMode)
  };
}

export const graphReadInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { type: 'string', enum: ['overview', 'node', 'support', 'search'] },
    nodeId: { type: 'string', description: 'Node ID (w, l:, t:, a:, s:, note:).' },
    claimId: { type: 'string' },
    path: { type: 'string' },
    query: { type: 'string' },
    before: { type: 'string', description: 'ISO-8601 cutoff.' },
    limit: { type: 'integer' },
    cursor: { type: 'string' }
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

/** Normalizes strict-mode `null` or empty-string arguments back to `undefined`, unwraps accidental `rho_call` envelopes, and auto-infers `mode`. */
export function normalizeGraphReadInput(raw: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    clean[k] = v;
  }
  const keys = Object.keys(clean);
  if (
    keys.length > 0 &&
    keys.every(k => k === 'input' || k === 'contractRef' || k === 'operation' || k === 'maxBytes') &&
    clean.input &&
    typeof clean.input === 'object' &&
    !Array.isArray(clean.input) &&
    (clean.operation === undefined || clean.operation === 'graph.read')
  ) {
    return normalizeGraphReadInput(clean.input as Record<string, unknown>);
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
    title: 'Read Work Graph',
    description: 'Read-only project work graph: lines, sessions, lineage, stale claims. {} overview; claimId/path support; nodeId expand; query search.',
    annotations: graphReadAnnotations,
    inputSchema: normalizeGraphReadWireSchema(wireMode)
  };
}

export const kernelRunInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    language: { type: 'string', enum: ['python', 'r'] },
    code: { type: 'string', minLength: 1, maxLength: 65536 },
    purpose: { type: 'string', maxLength: 200 },
    notebook: { type: 'string', minLength: 1, maxLength: 128 },
    place: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' },
    expectedPlaceAt: { type: 'string', minLength: 1, maxLength: 64 },
    waitMs: { type: 'integer', minimum: 0, maximum: 600000 },
    changeId: { type: 'string', minLength: 1, maxLength: 128 }
  },
  required: ['language', 'code']
};

export function normalizeKernelRunWireSchema(wireMode: 'standard' | 'strict' = 'standard') {
  if (wireMode !== 'strict') return structuredClone(kernelRunInputSchema);
  const props: Record<string, Record<string, unknown>> = {};
  const keys = Object.keys(kernelRunInputSchema.properties) as Array<keyof typeof kernelRunInputSchema.properties>;
  for (const key of keys) {
    const raw = structuredClone(kernelRunInputSchema.properties[key]) as Record<string, unknown>;
    if (key === 'language' || key === 'code') {
      props[key] = raw;
      continue;
    }
    const scalarType = raw.type as string;
    delete raw.minLength;
    props[key] = { ...raw, type: [scalarType, 'null'] };
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties: props,
    required: keys
  };
}

export function normalizeKernelRunInput(raw: Record<string, unknown> | null | undefined, autoChangeId?: () => string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && k !== 'code' && k !== 'place' && k !== 'expectedPlaceAt' && v.trim() === '') continue;
    clean[k] = v;
  }
  if (typeof clean.language === 'string') {
    const lower = clean.language.trim().toLowerCase();
    clean.language = lower === 'py' || lower === 'python3' ? 'python' : lower;
  }
  if (!clean.changeId && autoChangeId) clean.changeId = autoChangeId();
  if (clean.waitMs === undefined) clean.waitMs = 120000;
  return clean;
}

export function buildRhoKernelRunTool(wireMode: 'standard' | 'strict' = 'standard') {
  return {
    name: 'rho_kernel_run',
    title: 'Run Notebook Cell',
    description: 'Run R/Python in a shared notebook at a place. Inline stdout.',
    inputSchema: normalizeKernelRunWireSchema(wireMode)
  };
}

export function mcpToolsForConnection(connection: { profile?: string; methods?: string[] }, wireMode: 'standard' | 'strict' = 'standard') {
  const tools: Array<Record<string, unknown>> = [...mcpTools];
  const canReadGraph = process.env.RHO_DISABLE_WORK_GRAPH !== '1' && connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('graph.read');
  if (canReadGraph) tools.push(buildRhoGraphReadTool(wireMode));
  const canReadVisual = process.env.RHO_DISABLE_VISUAL_LENS !== '1' && connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('visual.read');
  if (canReadVisual) tools.push(buildRhoVisualReadTool(wireMode));
  const canRunKernel = process.env.RHO_DISABLE_KERNEL_TOOL !== '1' && connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('kernel.run');
  if (canRunKernel) tools.push(buildRhoKernelRunTool(wireMode));
  return tools;
}

export const conditionalMcpTools = [
  { name: 'rho_graph_read', requiresMethod: 'graph.read', description: buildRhoGraphReadTool().description },
  { name: 'rho_visual_read', requiresMethod: 'visual.read', description: buildRhoVisualReadTool().description },
  { name: 'rho_kernel_run', requiresMethod: 'kernel.run', description: buildRhoKernelRunTool().description }
];

export const mcpEntry = {
  entry: './mcp', transport: 'stdio',
  tools: [...mcpTools, buildRhoGraphReadTool(), buildRhoVisualReadTool(), buildRhoKernelRunTool()].map(({ name, description }) => ({ name, description })),
};
