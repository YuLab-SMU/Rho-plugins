#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { retainAgentIntent } from './agent-intents.js';
import { mcpTools as baseTools, buildRhoGraphReadTool, buildRhoVisualReadTool, mcpToolsForConnection, normalizeGraphReadInput, normalizeVisualReadInput } from './mcp-entry.js';
import { LayeredMcp } from './layered.js';
import { ResultPages, resultLimits } from './result-pages.js';
import { Ajv } from 'ajv';
import { Fault, atomicJson, canonical, digest, readJson, requireThat, stateDirectory } from '@rho-workspace/plugin-contracts';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';

const descriptor = process.env.RHO_AGENT_CONNECTION;
if (!descriptor) throw new Error('Set RHO_AGENT_CONNECTION to a private connection file.');
const c = JSON.parse(await fs.readFile(descriptor, 'utf8'));
const endpoint = new URL(c.url);
if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1') throw new Error('Only the local Rho service is supported.');
const limits = { ...resultLimits,
  maxResultBytes: Number(process.env.RHO_MAX_RESULT_BYTES ?? resultLimits.maxResultBytes),
  maxRetainedBytes: Number(process.env.RHO_MAX_RETAINED_RESULT_BYTES ?? resultLimits.maxRetainedBytes),
  maxResults: Number(process.env.RHO_MAX_RESULTS ?? resultLimits.maxResults) };
requireThat(Object.values(limits).every(n => Number.isSafeInteger(n) && n > 0) && limits.maxResultBytes > 2048 && limits.maxRetainedBytes >= limits.maxResultBytes, 'invalid', 'Invalid result retention budget.');
// The transport's own allowance for one call. An operation asked to wait for its work (kernel.run's
// waitMs, at most ten minutes) gets that long on top; otherwise a cell still running within the
// wait it was given ended the call at 30 s with an unknown outcome, and the Agent left the session.
const transportMs = Number(process.env.RHO_TRANSPORT_MS ?? 30000);
requireThat(Number.isSafeInteger(transportMs) && transportMs > 0, 'invalid', 'Invalid transport allowance.');
const allowance = (input: Record<string, unknown>) => transportMs + (Number.isSafeInteger(input.waitMs) && (input.waitMs as number) > 0 ? Math.min(input.waitMs as number, 600000) : 0);

function clientHeader(): Record<string, string> {
  let info: { name?: string; version?: string } | undefined;
  try { info = server.getClientVersion(); } catch { return {}; }
  if (!info?.name) return {};
  return { 'x-rho-client': [info.name, info.version].filter(Boolean).map(x => encodeURIComponent(String(x).slice(0, 128))).join('/') };
}
async function invoke(method: string, input: Record<string, unknown> = {}, contractRef?: string) {
  const body = JSON.stringify({ ...input, projectId: c.projectId });
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const request = http.request(new URL('/api/v2/' + method, endpoint), { method: 'POST', signal: AbortSignal.timeout(allowance(input)),
      headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...clientHeader(), ...(contractRef ? { 'x-rho-contract-ref': contractRef } : {}) } }, resolve);
    request.once('error', error => reject((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'
      ? new Fault('unavailable', `Rho is not running at ${c.url}, so this call did not reach it and nothing ran. Ask the person to start Rho, then call again.`, { url: c.url, delivered: false })
      : error));
    request.end(body);
  });
  const chunks: Buffer[] = []; let size = 0;
  for await (const part of response as AsyncIterable<Buffer>) {
    size += part.byteLength;
    if (size > limits.maxResultBytes - 2048) {
      response.destroy();
      throw new Fault('limit', 'The response exceeded the transport budget. The operation may have completed; observe its original identity, never submit replacement work.', { limit: 'maxResultBytes', maximum: limits.maxResultBytes, outcomeUnknown: true });
    }
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const connection = { ...c, profile: c.profile ?? 'layered-business' };
const cacheEntries = Number(process.env.RHO_KNOWLEDGE_CACHE_ENTRIES ?? 128), cacheBytes = Number(process.env.RHO_KNOWLEDGE_CACHE_BYTES ?? 4194304);

async function knowledgeStore(descriptor: string, who: { projectId: string; profile: string }) {
  const owner = await fs.realpath(path.dirname(descriptor));
  const directory = await stateDirectory(owner, 'mcp-knowledge-' + digest(canonical([who.projectId, who.profile])));
  const file = (ref: string) => { requireThat(/^[a-f0-9]{64}$/.test(ref), 'condition', 'A retained body is named by its own content digest.'); return path.join(directory, ref + '.json'); };
  const kept = async () => {
    const names = (await fs.readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    return Promise.all(names.map(async name => { const stat = await fs.stat(path.join(directory, name)); return { name, at: stat.mtimeMs, size: stat.size }; }));
  };
  let writes = Promise.resolve();
  return {
    async load() {
      const objects: any[] = []; let bytes = 0;
      for (const entry of (await kept()).sort((a, b) => b.at - a.at).slice(0, cacheEntries)) {
        if (bytes + entry.size > cacheBytes) continue;
        try { objects.push(await readJson(path.join(directory, entry.name))); bytes += entry.size; }
        catch { /* a body that cannot be read is not knowledge this process holds */ }
      }
      return objects;
    },
    remember(object: any) {
      writes = writes.then(async () => {
        const bytes = Buffer.byteLength(JSON.stringify(object));
        if (bytes > cacheBytes) return;
        await atomicJson(file(object.ref), object);
        const sized = await kept(); let total = sized.reduce((sum, x) => sum + x.size, 0), count = sized.length;
        for (const old of sized.sort((a, b) => a.at - b.at)) {
          if (count <= cacheEntries && total <= cacheBytes) break;
          if (old.name === object.ref + '.json') continue;
          await fs.rm(path.join(directory, old.name), { force: true }); total -= old.size; count--;
        }
      }).catch(() => {});
      return writes;
    },
    forget(ref: string) {
      writes = writes.then(() => fs.rm(file(ref), { force: true })).catch(() => {});
      return writes;
    }
  };
}
const knowledge = await knowledgeStore(descriptor, connection);
const layer = new LayeredMcp(connection, { invoke, retain: (method, input) => retainAgentIntent(descriptor, c, method, input, Number(process.env.RHO_MAX_AGENT_INTENTS ?? 256)), remember: object => knowledge.remember(object), forget: ref => knowledge.forget(ref) }, cacheEntries, cacheBytes);
layer.seed(await knowledge.load());
const results = new ResultPages(path.dirname(descriptor), digest(c.projectId + ':' + c.externalSessionId + ':' + c.token), async operation => {
  const index = await layer.index({ search: operation });
  requireThat(index.ok && index.value.entries.some((e: any) => e.id === operation), 'scope', 'The operation that produced this result is no longer available to this connection.');
}, limits);

const wireMode = (): 'standard' | 'strict' => {
  const envMode = process.env.RHO_WIRE_SCHEMA ?? process.env.RHO_MCP_WIRE_SCHEMA;
  if (envMode === 'strict') return 'strict';
  if (envMode === 'standard') return 'standard';
  let name = '';
  try { name = (server.getClientVersion()?.name ?? '').toLowerCase(); } catch {}
  return /openai|codex-strict/.test(name) ? 'strict' : 'standard';
};

const ajv = new Ajv({ strict: false, allowUnionTypes: true, validateFormats: false });
const baseValidators = Object.fromEntries(baseTools.map(t => [t.name, ajv.compile(t.inputSchema)]));
const graphStandardValidator = ajv.compile(buildRhoGraphReadTool('standard').inputSchema);
const visualStandardValidator = ajv.compile(buildRhoVisualReadTool('standard').inputSchema);

const pkgVersion = await fs.readFile(new URL('../package.json', import.meta.url), 'utf8').then(t => String(JSON.parse(t).version ?? '0.5.0')).catch(() => '0.5.0');
const hasGraphGrant = () => process.env.RHO_DISABLE_WORK_GRAPH !== '1' && connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('graph.read');
const hasVisualGrant = () => process.env.RHO_DISABLE_VISUAL_LENS !== '1' && connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('visual.read');
const hasSkillsGrant = () => connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('skill.list') && connection.methods.includes('skill.read');
const legacyWorkGraphUri = 'skill://rho/layered-work-graph/SKILL.md';
const skillUri = (owner: string, name: string) => `skill://${owner}/${name}/SKILL.md`;
const skillSummary = (skill: { id: string; intent?: string; presentation?: { description?: string }; content?: string }) => {
  if (typeof skill.intent === 'string' && skill.intent.trim()) return skill.intent.trim();
  if (typeof skill.presentation?.description === 'string' && skill.presentation.description.trim()) return skill.presentation.description.trim();
  const line = String(skill.content ?? '').split('\n').find(l => l.trim() && !l.trim().startsWith('#') && !l.trim().startsWith('---'))?.trim();
  return line || skill.id;
};
const skillAllowedTools = (id: string) => id === 'rho.work-graph' && hasGraphGrant()
  ? ['rho_graph_read', 'rho_call']
  : id === 'rho.visual-lens' && hasVisualGrant()
    ? ['rho_visual_read', 'rho_call']
    : ['rho_index', 'rho_resolve', 'rho_call', 'rho_read'];
const skillOrder = (a: { id: string; owner?: string }, b: { id: string; owner?: string }) => {
  const rank = (s: { id: string; owner?: string }) => s.id === 'rho.work-graph' ? 0 : s.id === 'rho.visual-lens' ? 1 : s.id === 'rho.workspace' ? 2 : (s.owner ?? 'rho') === 'rho' ? 3 : 4;
  return rank(a) - rank(b) || a.id.localeCompare(b.id);
};

// Formats a `visual.read` reply into native MCP multimodal content blocks:
// a compact JSON text summary (never dumping raw base64 into text tokens) paired with
// a native `{ type: 'image', data, mimeType }` block when pixels were rendered.
function formatVisualMcpReply(result: any) {
  if (!result || typeof result !== 'object' || !result.ok || !result.value || typeof result.value !== 'object') {
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: !result?.ok };
  }
  const { image, ...rest } = result.value as Record<string, any>;
  const hasImage = image && typeof image === 'object' && typeof image.dataBase64 === 'string' && image.dataBase64.length > 0 && typeof image.mimeType === 'string';
  const imageMeta = hasImage
    ? {
        mimeType: image.mimeType,
        format: image.format,
        width: image.width,
        height: image.height,
        bytes: image.bytes,
        sha256: image.sha256,
        ...(image.fallbackFrom ? { fallbackFrom: image.fallbackFrom } : {}),
      }
    : undefined;
  const textPayload = {
    ...result,
    value: {
      ...rest,
      ...(imageMeta ? { image: imageMeta } : {}),
    },
  };
  const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
    { type: 'text', text: JSON.stringify(textPayload) },
  ];
  if (hasImage) {
    content.push({ type: 'image', data: image.dataBase64, mimeType: image.mimeType });
  }
  return { content, isError: false };
}
const legacyGraphFallbackBody = '# Layered Work Graph (`graph.read` / `rho_graph_read`)\n\nCall `rho_graph_read({})` for overview, `{ nodeId }` to expand, `{ claimId }` or `{ path }` for support lineage, and `{ query }` to search.\n';

const server = new Server(
  { name: 'rho-project', version: pkgVersion },
  { capabilities: { tools: {}, ...((hasSkillsGrant() || hasGraphGrant()) ? { experimental: { 'io.modelcontextprotocol/skills': { version: '2026-09' } } } : {}) } }
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcpToolsForConnection(connection, wireMode()) }));

// SEP-2640: io.modelcontextprotocol/skills (skills/list & skills/get)
// Served dynamically from the application's canonical operation Skills (`skill.list` / `skill.read`)
// so MCP clients always see every Rho and selected plugin workflow from one source of truth.
server.fallbackRequestHandler = async (request: any) => {
  if (request.method === 'skills/list') {
    if (hasSkillsGrant()) {
      const reply = await invoke('skill.list', {});
      if (reply?.ok && Array.isArray(reply.value)) {
        const ordered = [...reply.value].sort(skillOrder);
        return {
          skills: ordered.map((s: any) => ({
            uri: skillUri(s.owner ?? 'rho', s.name ?? String(s.id).replaceAll('.', '-')),
            id: s.id,
            name: s.name ?? String(s.id).replaceAll('.', '-'),
            version: s.version,
            owner: s.owner ?? 'rho',
            description: skillSummary(s),
            digest: 'sha256:' + s.digest,
            allowedTools: skillAllowedTools(s.id),
            ttlMs: 300000
          }))
        };
      }
    }
    if (!hasGraphGrant()) return { skills: [] };
    return {
      skills: [{
        uri: legacyWorkGraphUri,
        id: 'rho.work-graph',
        name: 'rho-work-graph',
        description: 'Orient on project work lines, multi-client history, claim staleness and artifact provenance via graph.read.',
        digest: 'sha256:' + digest(legacyGraphFallbackBody),
        allowedTools: ['rho_graph_read', 'rho_call'],
        ttlMs: 300000
      }]
    };
  }
  if (request.method === 'skills/get') {
    const rawTarget = String(request.params?.uri ?? request.params?.id ?? request.params?.name ?? '').trim();
    const target = rawTarget === legacyWorkGraphUri ? 'rho.work-graph' : rawTarget;
    if (hasSkillsGrant()) {
      const listed = await invoke('skill.list', {});
      const all = listed?.ok && Array.isArray(listed.value) ? listed.value : [];
      const matched = all.find((s: any) => {
        const owner = s.owner ?? 'rho';
        const name = s.name ?? String(s.id).replaceAll('.', '-');
        return target === s.id || target === name || target === skillUri(owner, name);
      });
      requireThat(matched, 'not_found', 'Requested MCP Skill is not available on this connection.');
      const readReply = await invoke('skill.read', { skillId: matched.id });
      const skill = readReply?.ok && readReply.value ? readReply.value : matched;
      const owner = skill.owner ?? 'rho';
      const name = skill.name ?? String(skill.id).replaceAll('.', '-');
      return {
        uri: skillUri(owner, name),
        id: skill.id,
        name,
        version: skill.version,
        owner,
        mimeType: 'text/markdown',
        digest: 'sha256:' + skill.digest,
        allowedTools: skillAllowedTools(skill.id),
        ttlMs: 300000,
        content: skill.content
      };
    }
    requireThat(hasGraphGrant() && (rawTarget === legacyWorkGraphUri || target === 'rho.work-graph' || target === 'rho-work-graph' || target === skillUri('rho', 'rho-work-graph')), 'not_found', 'Requested MCP Skill is not available on this connection.');
    return {
      uri: legacyWorkGraphUri,
      id: 'rho.work-graph',
      name: 'rho-work-graph',
      mimeType: 'text/markdown',
      digest: 'sha256:' + digest(legacyGraphFallbackBody),
      allowedTools: ['rho_graph_read', 'rho_call'],
      ttlMs: 300000,
      content: legacyGraphFallbackBody
    };
  }
  throw new McpError(ErrorCode.MethodNotFound, `Method not found: ${request.method}`);
};

server.setRequestHandler(CallToolRequestSchema, async request => {
  try {
    const rawInput = (request.params.arguments ?? {}) as Record<string, unknown>;
    if (request.params.name === 'rho_graph_read') {
      requireThat(hasGraphGrant(), 'scope', 'Selected connection does not authorize graph.read.');
      const normalized = normalizeGraphReadInput(rawInput);
      if (Object.hasOwn(normalized, 'projectId') || !graphStandardValidator(normalized)) {
        const allowedFields = Object.keys(buildRhoGraphReadTool('standard').inputSchema.properties ?? {});
        const errs = Object.hasOwn(normalized, 'projectId')
          ? ['projectId is injected automatically by the private connection']
          : (graphStandardValidator.errors ?? []).slice(0, 3).map((e: any) => {
              if (e.keyword === 'additionalProperties' && e.params?.additionalProperty) return `unknown field "${e.params.additionalProperty}"`;
              if (e.keyword === 'required' && e.params?.missingProperty) return `missing required field "${e.params.missingProperty}"`;
              return `${e.instancePath || '/'}: ${e.message ?? e.keyword}`;
            });
        const contractHint = typeof rawInput.contractRef === 'string'
          ? ' Use rho_call to execute contractRef operations; rho_graph_read accepts flat fields directly.'
          : '';
        requireThat(false, 'invalid', `Invalid arguments for rho_graph_read${errs.length ? ` (${errs.join('; ')})` : ''}. Allowed fields: ${allowedFields.join(', ')}.${contractHint}`, { tool: 'rho_graph_read', allowedFields, issues: errs });
      }
      const explicitLimit = typeof normalized.limit === 'number' ? normalized.limit : 0;
      const graphMaxBytes = explicitLimit > 50 ? Math.min(262144, explicitLimit * 1024) : 16384;
      const result = await results.deliver('graph.read', () => invoke('graph.read', normalized), graphMaxBytes);
      let text: string;
      if (result.ok && result.value && typeof result.value === 'object' && typeof result.value.topology === 'string') {
        const { topology, ...restValue } = result.value as Record<string, unknown>;
        text = topology + '\n\n' + JSON.stringify({ ...result, value: restValue });
      } else {
        text = JSON.stringify(result);
      }
      return {
        content: [{ type: 'text', text }],
        ...(result.ok && result.value && typeof result.value === 'object' ? { structuredContent: result.value } : {}),
        isError: !result.ok
      };
    }
    if (request.params.name === 'rho_visual_read') {
      requireThat(hasVisualGrant(), 'scope', 'Selected connection does not authorize visual.read.');
      const normalized = normalizeVisualReadInput(rawInput);
      requireThat(!Object.hasOwn(normalized, 'projectId') && visualStandardValidator(normalized), 'invalid', 'Input does not match the visual.read contract.');
      const result = await invoke('visual.read', normalized);
      return formatVisualMcpReply(result);
    }
    const validate = baseValidators[request.params.name];
    if (!validate || !validate(rawInput)) {
      const schemaProps = Object.keys(baseTools.find(t => t.name === request.params.name)?.inputSchema?.properties ?? {});
      const errs = (validate?.errors ?? []).slice(0, 3).map((e: any) => {
        if (e.keyword === 'additionalProperties' && e.params?.additionalProperty) return `unknown field "${e.params.additionalProperty}"`;
        if (e.keyword === 'required' && e.params?.missingProperty) return `missing required field "${e.params.missingProperty}"`;
        return `${e.instancePath || '/'}: ${e.message ?? e.keyword}`;
      });
      requireThat(false, 'invalid', `Invalid arguments for ${request.params.name}${errs.length ? ` (${errs.join('; ')})` : ''}.${schemaProps.length ? ` Allowed fields: ${schemaProps.join(', ')}.` : ''}`, { tool: request.params.name, allowedFields: schemaProps, issues: errs });
    }
    const callOp = request.params.name === 'rho_call'
      ? (typeof rawInput.operation === 'string' && rawInput.operation ? rawInput.operation : (layer.operationOf(String(rawInput.contractRef ?? '')) ?? 'unknown'))
      : '';
    if (request.params.name === 'rho_call' && callOp === 'visual.read') {
      const result = await layer.call(rawInput);
      return formatVisualMcpReply(result);
    }
    const result = request.params.name === 'rho_index' ? await layer.index(rawInput)
      : request.params.name === 'rho_resolve' ? await layer.resolve(rawInput)
      : request.params.name === 'rho_read' ? { apiVersion: '2.0', ok: true, value: await results.read(rawInput as any) }
      : await results.deliver(callOp, () => layer.call(rawInput), rawInput.maxBytes as number | undefined);
    return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.ok };
  } catch (e) {
    const error = e instanceof Fault ? { kind: e.kind, message: e.message, details: e.details } : { kind: 'unknown', message: 'Delivery outcome unknown. Observe the original write identity; do not mint a replacement.' };
    return { content: [{ type: 'text', text: JSON.stringify({ apiVersion: '2.0', ok: false, error: { ...error, continuation: 'Keep original write identities and obtained output. Refresh the small index or resolve complete contracts when needed.' } }) }], isError: true };
  }
});
await server.connect(new StdioServerTransport());
