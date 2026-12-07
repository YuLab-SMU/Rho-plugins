#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { retainAgentIntent } from './agent-intents.js';
import { mcpTools as baseTools, buildRhoGraphReadTool, mcpToolsForConnection, normalizeGraphReadInput } from './mcp-entry.js';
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

async function knowledgeStore(descriptor: string, who: { projectId: string; externalSessionId: string }) {
  const owner = await fs.realpath(path.dirname(descriptor));
  const directory = await stateDirectory(owner, 'mcp-knowledge-' + digest(canonical([who.projectId, who.externalSessionId])));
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
const knowledge = await knowledgeStore(descriptor, c);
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

const graphSkillContent = `---
name: rho-work-graph
description: Orient on project work lines, multi-client history, claim staleness and artifact provenance via graph.read.
---

# Rho Layered Work Graph

1. On entering an existing project, resuming across sessions, or diagnosing a failure/discrepancy, call \`rho_graph_read\` with \`{}\` (or \`rho_call\` on \`graph.read\`) FIRST before scanning directories or grepping transcripts.
2. Check \`claims\` in \`overview\`: if \`staleFiles\` is non-empty (\`later\` is \`"kept"\` or \`"written"\`), \`changedByStep\` names the exact step that updated the artifact after the claim was written. Call \`rho_graph_read({ claimId })\` to inspect \`boundAtClaim\` vs \`latestCaptured\` before quoting numbers from \`project-notes.md\`.
3. Drill down progressively: expand \`line\` -> \`talk\` -> \`ask\` -> \`activity\` -> \`step\` via \`{ nodeId }\` only along relevant or \`failed > 0\` branches; use \`{ path }\` or \`{ claimId }\` for upstream lineage (\`support\`) and \`{ query }\` for bilingual/code search.
4. Keep epistemic bases distinct: \`observed\` means seen at runtime or during a command window (not causal proof for concurrent disk writes), \`named\` means static command/AST mention, \`reported\` means explicit tool receipt, and \`declared\` means unchecked notes text.
5. Never mint a replacement execution identity for an \`unknown\` or unacknowledged run; inspect existing records and exact \`{ id, version }\` snapshots first.
`;
const graphSkillDigest = 'sha256:' + digest(graphSkillContent);
const hasGraphGrant = () => connection.profile !== 'layered-presentation' && Array.isArray(connection.methods) && connection.methods.includes('graph.read');

const server = new Server(
  { name: 'rho-project', version: '0.5.0' },
  { capabilities: { tools: {}, ...(hasGraphGrant() ? { experimental: { 'io.modelcontextprotocol/skills': { version: '2026-09' } } } : {}) } }
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcpToolsForConnection(connection, wireMode()) }));

// SEP-2640: io.modelcontextprotocol/skills (skills/list & skills/get)
server.fallbackRequestHandler = async (request: any) => {
  if (request.method === 'skills/list') {
    if (!hasGraphGrant()) return { skills: [] };
    return {
      skills: [{
        uri: 'skill://rho/layered-work-graph/SKILL.md',
        id: 'rho.work-graph',
        name: 'rho-work-graph',
        description: 'Orient on project work lines, multi-client history, claim staleness and artifact provenance via graph.read.',
        digest: graphSkillDigest,
        allowedTools: ['rho_graph_read', 'rho_call'],
        ttlMs: 300000
      }]
    };
  }
  if (request.method === 'skills/get') {
    const target = request.params?.uri ?? request.params?.id;
    requireThat(hasGraphGrant() && (target === 'skill://rho/layered-work-graph/SKILL.md' || target === 'rho.work-graph' || target === 'rho-work-graph'), 'not_found', 'Requested MCP Skill is not available on this connection.');
    return {
      uri: 'skill://rho/layered-work-graph/SKILL.md',
      id: 'rho.work-graph',
      name: 'rho-work-graph',
      mimeType: 'text/markdown',
      digest: graphSkillDigest,
      allowedTools: ['rho_graph_read', 'rho_call'],
      ttlMs: 300000,
      content: graphSkillContent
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
      requireThat(!Object.hasOwn(normalized, 'projectId') && graphStandardValidator(normalized), 'invalid', 'Input does not match the graph.read contract.');
      const result = await results.deliver('graph.read', () => invoke('graph.read', normalized), 262144);
      const topology = result.ok && typeof result.value?.topology === 'string' ? result.value.topology + '\n\n' : '';
      return {
        content: [{ type: 'text', text: topology + JSON.stringify(result) }],
        ...(result.ok && result.value && typeof result.value === 'object' ? { structuredContent: result.value } : {}),
        isError: !result.ok
      };
    }
    const validate = baseValidators[request.params.name];
    requireThat(validate && validate(rawInput), 'invalid', 'Use the selected discovery, call or result-page schema.');
    const result = request.params.name === 'rho_index' ? await layer.index(rawInput)
      : request.params.name === 'rho_resolve' ? await layer.resolve(rawInput)
      : request.params.name === 'rho_read' ? { apiVersion: '2.0', ok: true, value: await results.read(rawInput as any) }
      : await results.deliver(String(rawInput.operation), () => layer.call(rawInput), rawInput.maxBytes as number | undefined);
    return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.ok };
  } catch (e) {
    const error = e instanceof Fault ? { kind: e.kind, message: e.message, details: e.details } : { kind: 'unknown', message: 'Delivery outcome unknown. Observe the original write identity; do not mint a replacement.' };
    return { content: [{ type: 'text', text: JSON.stringify({ apiVersion: '2.0', ok: false, error: { ...error, continuation: 'Keep original write identities and obtained output. Refresh the small index or resolve complete contracts when needed.' } }) }], isError: true };
  }
});
await server.connect(new StdioServerTransport());
