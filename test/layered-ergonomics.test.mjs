import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonical, digest } from '@rho-workspace/plugin-contracts';
import { LayeredMcp } from '../plugins/agent/dist/layered.js';
import { mcpToolsForConnection, normalizeGraphReadInput, normalizeKernelRunInput, normalizeVisualReadInput } from '../plugins/agent/dist/mcp-entry.js';
import { defaultClaudeDisallowedTools } from '../plugins/agent/dist/conversation.js';
import { writeClaudePlugin } from '../plugins/agent/dist/claude-plugin.js';
import { Annotations, readOpenAnnotationSummaries } from '../plugins/annotations/dist/index.js';
import { Tables, declarationValidator as tableDeclarationValidator } from '../plugins/tables/dist/index.js';
import { Files } from '../plugins/files/dist/index.js';

test('WP6/WP7 LayeredMcp ergonomics: query alias, optional operation derivation, precise Ajv diagnostics, and RHO_DISABLE_WORK_GRAPH gating', async () => {
  const seenIndexes = [];
  const seenCalls = [];
  const contractContent = {
    method: 'annotation.reply',
    owner: 'annotations',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        annotationId: { type: 'string', minLength: 1 },
        expectedVersion: { type: 'integer', minimum: 1 },
        replyTo: { type: 'string', minLength: 1 },
        changeId: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1 },
      },
      required: ['annotationId', 'expectedVersion', 'replyTo', 'changeId', 'text'],
    },
    outputSchema: { type: 'object' },
    definitions: {},
    requiredSkillRefs: [],
  };
  const contractObj = { ref: digest(canonical(contractContent)), kind: 'contract', content: contractContent };

  const layer = new LayeredMcp(
    { profile: 'layered-business', methods: ['annotation.reply'] },
    {
      invoke: async (method, input, ref) => {
        if (method === 'capability.index') {
          seenIndexes.push(input);
          return { ok: true, value: { entries: [] } };
        }
        if (method === 'capability.resolve') {
          return { ok: true, value: { items: [contractObj] } };
        }
        seenCalls.push({ method, input, ref });
        return { ok: true, value: { replied: true } };
      },
      retain: async () => {},
    },
  );

  // 1. rho_index accepts `query` as an alias for `search`.
  await layer.index({ query: 'annotation' });
  assert.equal(seenIndexes[0].query.search, 'annotation');

  // 2. Unresolved contractRef still fails with `condition` and names `rho_resolve`.
  await assert.rejects(
    layer.call({ operation: 'annotation.reply', contractRef: contractObj.ref, input: {} }),
    e => e.kind === 'condition' && /rho_resolve/.test(e.message),
  );

  // 3. After resolve, `rho_call` succeeds even when `operation` is omitted!
  await layer.resolve({ catalogRef: '0'.repeat(64), selected: ['annotation.reply'] });
  assert.equal(layer.operationOf(contractObj.ref), 'annotation.reply');
  const res = await layer.call({
    contractRef: contractObj.ref,
    input: { annotationId: 'n1', expectedVersion: 1, replyTo: 'm1', changeId: 'c1', text: 'Done' },
  });
  assert.equal(res.ok, true);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].method, 'annotation.reply');

  // 4. Mismatched explicit `operation` still fails with `condition` and tells the caller the actual method.
  await assert.rejects(
    layer.call({ operation: 'annotations.reply', contractRef: contractObj.ref, input: {} }),
    e => e.kind === 'condition' && /annotation\.reply/.test(e.message),
  );

  // 5. Missing required fields report exact field names instead of generic schema error.
  await assert.rejects(
    layer.call({ contractRef: contractObj.ref, input: { annotationId: 'n1', text: 'Hi' } }),
    e => e.kind === 'invalid' && /expectedVersion|replyTo|changeId/.test(e.message),
  );

  // 6. mcpToolsForConnection stays compact and honors RHO_DISABLE_WORK_GRAPH / RHO_DISABLE_VISUAL_LENS toggles.
  const prevGraph = process.env.RHO_DISABLE_WORK_GRAPH;
  const prevVisual = process.env.RHO_DISABLE_VISUAL_LENS;
  try {
    delete process.env.RHO_DISABLE_WORK_GRAPH;
    delete process.env.RHO_DISABLE_VISUAL_LENS;
    const withGraph = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read'] });
    assert.deepEqual(withGraph.map(t => t.name), ['rho_index', 'rho_resolve', 'rho_call', 'rho_read', 'rho_graph_read']);
    assert.ok(Buffer.byteLength(JSON.stringify(withGraph)) <= 3200, `5-tool bytes=${Buffer.byteLength(JSON.stringify(withGraph))}`);

    const withBoth = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read', 'visual.read'] });
    assert.deepEqual(withBoth.map(t => t.name), ['rho_index', 'rho_resolve', 'rho_call', 'rho_read', 'rho_graph_read', 'rho_visual_read']);
    assert.ok(Buffer.byteLength(JSON.stringify(withBoth)) <= 3900, `6-tool bytes=${Buffer.byteLength(JSON.stringify(withBoth))}`);

    const strictWithBoth = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read', 'visual.read'] }, 'strict');
    const strictVisual = strictWithBoth.find(t => t.name === 'rho_visual_read');
    assert.ok(strictVisual && Array.isArray(strictVisual.inputSchema.required) && strictVisual.inputSchema.required.length <= 16);

    process.env.RHO_DISABLE_VISUAL_LENS = '1';
    const withoutVisual = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read', 'visual.read'] });
    assert.deepEqual(withoutVisual.map(t => t.name), ['rho_index', 'rho_resolve', 'rho_call', 'rho_read', 'rho_graph_read']);
    assert.ok(Buffer.byteLength(JSON.stringify(withoutVisual)) <= 3200);

    process.env.RHO_DISABLE_WORK_GRAPH = '1';
    const withoutBoth = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read', 'visual.read'] });
    assert.deepEqual(withoutBoth.map(t => t.name), ['rho_index', 'rho_resolve', 'rho_call', 'rho_read']);
  } finally {
    if (prevGraph === undefined) delete process.env.RHO_DISABLE_WORK_GRAPH;
    else process.env.RHO_DISABLE_WORK_GRAPH = prevGraph;
    if (prevVisual === undefined) delete process.env.RHO_DISABLE_VISUAL_LENS;
    else process.env.RHO_DISABLE_VISUAL_LENS = prevVisual;
  }
});

test('WP11-WP13a: operation-only cached rho_call, rho_graph_read envelope unwrap, Stop hook, defaulted data.page, optional replyTo & .rho anchor sanitization', async () => {
  const seenCalls = [];
  const kernelContract = {
    method: 'kernel.run',
    owner: 'kernel',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        language: { enum: ['r', 'python'] },
        code: { type: 'string', minLength: 1 },
        changeId: { type: 'string', minLength: 1 },
      },
      required: ['language', 'code', 'changeId'],
    },
    outputSchema: { type: 'object' },
    definitions: {},
    requiredSkillRefs: [],
  };
  const kernelObj = { ref: digest(canonical(kernelContract)), kind: 'contract', content: kernelContract };

  const layer = new LayeredMcp(
    { profile: 'layered-business', methods: ['kernel.run', 'action.lookup'] },
    {
      invoke: async (method, input, ref) => {
        if (method === 'capability.index') return { ok: true, value: { entries: [] } };
        seenCalls.push({ method, input, ref });
        return { ok: true, value: { ran: true } };
      },
      retain: async () => {},
    },
  );

  // Uncached operation-only call fails with condition naming rho_resolve.
  await assert.rejects(
    layer.call({ operation: 'kernel.run', input: { language: 'python', code: '1+1', changeId: 'c1' } }),
    e => e.kind === 'condition' && /rho_resolve/.test(e.message),
  );
  // Missing both operation and contractRef fails with invalid.
  await assert.rejects(
    layer.call({ input: {} }),
    e => e.kind === 'invalid',
  );

  // Seeded contract allows 1-step `{ operation, input }` call while still sending verified contractRef.
  assert.equal(layer.seed([kernelObj]), 1);
  assert.equal(layer.contractRefOf('kernel.run'), kernelObj.ref);
  const callRes = await layer.call({
    operation: 'kernel.run',
    input: { language: 'python', code: 'print(42)', changeId: 'c1' },
  });
  assert.equal(callRes.ok, true);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].method, 'kernel.run');
  assert.equal(seenCalls[0].ref, kernelObj.ref);

  // Uncached other operation still rejected.
  await assert.rejects(
    layer.call({ operation: 'action.lookup', input: { operationId: 'op-1' } }),
    e => e.kind === 'condition' && /rho_resolve/.test(e.message),
  );

  // normalizeGraphReadInput unwraps accidental rho_call envelope for graph.read.
  assert.deepEqual(
    normalizeGraphReadInput({ contractRef: 'a'.repeat(64), input: { query: 'fit_day3' } }),
    { query: 'fit_day3', mode: 'search' },
  );
  assert.deepEqual(
    normalizeGraphReadInput({ contractRef: 'a'.repeat(64), input: {} }),
    {},
  );
  // Non-graph.read operation envelope is NOT silently unwrapped.
  assert.equal(
    normalizeGraphReadInput({ contractRef: 'a'.repeat(64), operation: 'kernel.run', input: {} }).operation,
    'kernel.run',
  );

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-wp11-plugins-'));
  try {
    // writeClaudePlugin accepts Stop hook with no matcher.
    const pluginDir = await writeClaudePlugin(path.join(tmpDir, 'plugins'), {
      name: 'rho',
      version: '0.5.17',
      description: 'Test stop hook',
      skills: [],
      hooks: [{ event: 'Stop', command: { file: process.execPath, args: ['-e', 'process.stdout.write("{}")'] }, timeoutSeconds: 10 }],
    });
    const hooksJson = JSON.parse(await fs.readFile(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
    assert.equal(hooksJson.hooks.Stop.length, 1);

    // Tables.page defaults offset=0 and limit=50 when omitted.
    const projDir = path.join(tmpDir, 'proj');
    const internalCsv = '.rho/plugins/runs/' + 'b'.repeat(64) + '/artifacts/partial_fit.csv';
    await fs.mkdir(path.dirname(path.join(projDir, internalCsv)), { recursive: true });
    await fs.writeFile(path.join(projDir, internalCsv), 'sample_id,value\ns1,10\ns2,20\n', 'utf8');
    const files = new Files(projDir, 'proj-wp11', {}, [tableDeclarationValidator]);
    const reg = await files.register(
      internalCsv,
      { operationId: 'op-1', inputs: [], transform: 'test' },
      'partial',
      { rows: 2 },
      {
        path: internalCsv,
        kind: 'table',
        format: {
          encoding: 'csv',
          columns: [
            { name: 'sample_id', type: 'string', nullValues: [] },
            { name: 'value', type: 'number', nullValues: [] },
          ],
          key: { column: 'sample_id', namespace: 'samples' },
        },
      },
    );
    const tables = new Tables(files);
    const paged = await tables.page({ id: reg.id, version: reg.version });
    assert.equal(paged.offset, 0);
    assert.equal(paged.rows.length, 2);

    // Annotations: sanitize `.rho/plugins/runs/...` anchor path and allow optional `replyTo`.
    const annotations = new Annotations(projDir, { tables, files });
    const created = await annotations.create(
      {
        annotationId: 'handoff-1',
        expectedVersion: 0,
        changeId: 'create-1',
        anchor: { kind: 'table', resource: { id: reg.id, version: reg.version }, entities: ['s1'] },
        text: 'Inspect partial output.',
      },
      'browser:local',
    );
    const summaries = await readOpenAnnotationSummaries(projDir);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].anchorSummary, 'run-artifact:partial_fit.csv rows:s1');
    assert.equal(summaries[0].path, undefined);
    assert.deepEqual(summaries[0].resource, { id: reg.id, version: reg.version });

    const replied = await annotations.reply(
      {
        annotationId: 'handoff-1',
        expectedVersion: created.version,
        changeId: 'reply-1',
        text: 'Verified partial rows without duplicate execution.',
      },
      'agent:test',
    );
    assert.equal(replied.version, 2);
    assert.equal(replied.messages.length, 2);
    assert.equal(replied.messages[1].replyTo, created.messages[0].id);

    // Stale expectedVersion still fails even when replyTo is omitted.
    await assert.rejects(
      annotations.reply(
        { annotationId: 'handoff-1', expectedVersion: 1, changeId: 'reply-stale', text: 'Late' },
        'agent:test',
      ),
      e => e.kind === 'stale',
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WP16-WP20: auto-resolve authorized rho_call, mismatched contractRef healing, leaked envelope strip, data.page shorthand, rho_kernel_run & disallowed CLI tools', async () => {
  const mkContract = (method, owner, inputSchema) => {
    const content = { method, owner, inputSchema, outputSchema: { type: 'object' }, definitions: {}, requiredSkillRefs: [] };
    return { ref: digest(canonical(content)), kind: 'contract', content };
  };
  const lookupContract = mkContract('action.lookup', 'rho', {
    type: 'object', additionalProperties: false,
    properties: { operationId: { type: 'string', minLength: 1 } },
    required: ['operationId'],
  });
  const listContract = mkContract('resource.list', 'files', {
    type: 'object', additionalProperties: false,
    properties: { operationId: { type: 'string', minLength: 1 } },
    required: ['operationId'],
  });
  const pageContract = mkContract('data.page', 'tables', {
    type: 'object', additionalProperties: false,
    properties: {
      resource: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string', minLength: 1 }, version: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
        required: ['id', 'version'],
      },
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1 },
    },
    required: ['resource'],
  });
  const catalog = { 'action.lookup': lookupContract, 'resource.list': listContract, 'data.page': pageContract };
  const calls = [];
  let resolveCount = 0;

  const layer = new LayeredMcp(
    { profile: 'layered-business', methods: ['action.lookup', 'resource.list', 'data.page'] },
    {
      invoke: async (method, input, ref) => {
        if (method === 'capability.index') {
          const search = input.query?.search;
          const entries = Object.values(catalog)
            .filter(c => !search || c.content.method.includes(search))
            .map(c => ({ id: c.content.method, owner: c.content.owner, contractRef: c.ref }));
          return { ok: true, value: { catalogRef: '1'.repeat(64), entries } };
        }
        if (method === 'capability.resolve') {
          resolveCount++;
          const items = (input.selected ?? []).map(id => catalog[id]).filter(Boolean);
          return { ok: true, value: { items } };
        }
        calls.push({ method, input, ref });
        return { ok: true, value: { ok: true } };
      },
      retain: async () => {},
    },
  );

  // 1. Uncached authorized operation auto-resolves in 1 step and caches contract for subsequent calls.
  const r1 = await layer.call({ operation: 'action.lookup', input: { operationId: 'op-1' } });
  assert.equal(r1.ok, true);
  assert.equal(resolveCount, 1);
  assert.equal(calls[0].method, 'action.lookup');
  assert.equal(calls[0].ref, lookupContract.ref);

  // 2. Mismatched neighboring contractRef pasted onto an authorized operation self-heals to the target operation's contract.
  const r2 = await layer.call({
    operation: 'resource.list',
    contractRef: lookupContract.ref,
    input: { operationId: 'op-1', contractRef: lookupContract.ref, operation: 'resource.list' },
  });
  assert.equal(r2.ok, true);
  assert.equal(calls[1].method, 'resource.list');
  assert.equal(calls[1].ref, listContract.ref);
  assert.deepEqual(calls[1].input, { operationId: 'op-1' });

  // 3. data.page accepts `resource: "<id>@<ver>"` and `{ resourceId, version }` shorthand.
  const ver = 'c'.repeat(64);
  const r3 = await layer.call({ operation: 'data.page', input: { resource: `res-1@${ver}` } });
  assert.equal(r3.ok, true);
  assert.deepEqual(calls[2].input, { resource: { id: 'res-1', version: ver } });

  const r4 = await layer.call({ operation: 'data.page', input: { resourceId: 'res-2', version: ver, limit: 25 } });
  assert.equal(r4.ok, true);
  assert.deepEqual(calls[3].input, { resource: { id: 'res-2', version: ver }, limit: 25 });

  // 4. Unauthorized operation is still strictly rejected without widening scope.
  await assert.rejects(
    layer.call({ operation: 'kernel.run', input: { language: 'python', code: '1+1', changeId: 'x' } }),
    e => e.kind === 'condition' || e.kind === 'scope',
  );

  // 5. rho_kernel_run conditional exposure, byte budget, and input normalization.
  const withKernel = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read', 'visual.read', 'kernel.run'] });
  assert.deepEqual(withKernel.map(t => t.name), ['rho_index', 'rho_resolve', 'rho_call', 'rho_read', 'rho_graph_read', 'rho_visual_read', 'rho_kernel_run']);
  assert.ok(Buffer.byteLength(JSON.stringify(withKernel)) <= 4500, `7-tool bytes=${Buffer.byteLength(JSON.stringify(withKernel))}`);
  const run = withKernel.find(tool => tool.name === 'rho_kernel_run').inputSchema;
  assert.equal(run.properties.place.type, 'string');
  assert.equal(run.properties.expectedPlaceAt.type, 'string');
  const strict = mcpToolsForConnection({ methods: ['kernel.run'] }, 'strict').find(tool => tool.name === 'rho_kernel_run').inputSchema;
  for (const key of ['place', 'expectedPlaceAt']) {
    assert.deepEqual(strict.properties[key].type, ['string', 'null']);
    assert.ok(strict.required.includes(key));
  }
  const pinned = { language: 'r', code: 'x', notebook: 'analysis', place: 'lab', expectedPlaceAt: new Date().toISOString() };
  assert.deepEqual(normalizeKernelRunInput(pinned), { ...pinned, waitMs: 120000 });
  const normKr = normalizeKernelRunInput({ language: 'PY', code: 'print(1)' }, () => 'kr-auto-1');
  assert.deepEqual(normKr, { language: 'python', code: 'print(1)', changeId: 'kr-auto-1', waitMs: 120000 });

  // 6. defaultClaudeDisallowedTools filters non-ACP heavy CLI/TUI tools.
  for (const name of ['DesignSync', 'Monitor', 'SendMessage', 'CronCreate', 'EnterWorktree', 'EnterPlanMode']) {
    assert.ok(defaultClaudeDisallowedTools.includes(name), `missing ${name}`);
  }

  // 7. normalizeVisualReadInput infers mode="scan" and sanitizes free-form note labels.
  assert.deepEqual(
    normalizeVisualReadInput({ preset: 'delta', note: '  Verify S0\t->\nS1 split  ', targets: ['outputs/fig.png'] }),
    { mode: 'scan', preset: 'delta', note: 'Verify S0 -> S1 split', targets: ['outputs/fig.png'] },
  );
  assert.deepEqual(normalizeVisualReadInput({ preset: 'integrity', note: '   \n\t ' }), { mode: 'scan', preset: 'integrity' });
  // Coerce conflicting non-scan mode to "scan" when scan-only preset/targets are given without WebUI targets (e.g. headless Smoke A).
  assert.deepEqual(
    normalizeVisualReadInput({ mode: 'tree', panel: 'none', preset: 'integrity' }),
    { mode: 'scan', preset: 'integrity' },
  );
  // Preserve explicit conflict when both scan-only preset and WebUI target page/workspace are provided (rejected cleanly without Chromium).
  assert.deepEqual(
    normalizeVisualReadInput({ mode: 'tree', page: 'studio', preset: 'integrity' }),
    { mode: 'tree', page: 'studio', preset: 'integrity' },
  );
  assert.deepEqual(
    normalizeVisualReadInput({ preset: 'integrity', includeImage: false }),
    { mode: 'scan', preset: 'integrity', includeImage: false },
  );

  // 8. Double-nested rho_call envelopes unwrap cleanly while preserving contract & scope checks.
  const rNested1 = await layer.call({
    input: {
      operation: 'action.lookup',
      input: { operationId: 'op-nested-1' },
    },
  });
  assert.equal(rNested1.ok, true);
  assert.equal(calls.at(-1).method, 'action.lookup');
  assert.deepEqual(calls.at(-1).input, { operationId: 'op-nested-1' });

  const rNested2 = await layer.call({
    operation: 'resource.list',
    input: {
      operation: 'resource.list',
      input: { operationId: 'op-nested-2' },
    },
  });
  assert.equal(rNested2.ok, true);
  assert.equal(calls.at(-1).method, 'resource.list');
  assert.deepEqual(calls.at(-1).input, { operationId: 'op-nested-2' });

  // Unauthorized nested operation is still rejected cleanly.
  await assert.rejects(
    layer.call({
      input: {
        operation: 'kernel.run',
        input: { language: 'python', code: '1+1', changeId: 'x' },
      },
    }),
    e => e.kind === 'condition' || e.kind === 'scope',
  );

  // 9. Stringified JSON object `input`, duplicate-changeId double-nested envelopes, and ungranted-op hints.
  const rJsonStr = await layer.call({
    operation: 'action.lookup',
    input: JSON.stringify({ operationId: 'op-json-str' }),
  });
  assert.equal(rJsonStr.ok, true);
  assert.deepEqual(calls.at(-1).input, { operationId: 'op-json-str' });
  assert.equal(layer.unwrapCallEnvelope({ operation: 'action.lookup', input: '{bad-json' }).input, '{bad-json');
  assert.equal(layer.unwrapCallEnvelope({ operation: 'action.lookup', input: '[1,2]' }).input, '[1,2]');

  // Identical changeId duplicated on outer envelope unwraps cleanly (with or without inner operation).
  const unwrappedWithOp = layer.unwrapCallEnvelope({
    operation: 'notes.append',
    input: { changeId: 'chg-1', operation: 'notes.append', input: { changeId: 'chg-1', title: 'T' } },
  });
  assert.deepEqual(unwrappedWithOp, { operation: 'notes.append', input: { changeId: 'chg-1', title: 'T' } });
  const unwrappedNoInnerOp = layer.unwrapCallEnvelope({
    operation: 'notes.append',
    input: { changeId: 'chg-2', input: { title: 'T2' } },
  });
  assert.deepEqual(unwrappedNoInnerOp, { operation: 'notes.append', input: { changeId: 'chg-2', title: 'T2' } });
  // Conflicting outer vs inner changeId is never silently overwritten or unwrapped.
  const conflicting = layer.unwrapCallEnvelope({
    operation: 'notes.append',
    input: { changeId: 'chg-a', input: { changeId: 'chg-b', title: 'T3' } },
  });
  assert.equal(conflicting.input.changeId, 'chg-a');
  assert.deepEqual(conflicting.input.input, { changeId: 'chg-b', title: 'T3' });

  // Unknown/ungranted operation without contractRef names available sibling operations instead of advising rho_resolve.
  await assert.rejects(
    layer.call({ operation: 'action.read', input: { operationId: 'op-1' } }),
    e => e.kind === 'condition' && /not available or granted/.test(e.message) && /action\.lookup/.test(e.message) && !/rho_resolve/.test(e.message),
  );

  // 10. Domain nouns in MCP tool descriptions + 1-shot annotation alias/payload normalization (field-2XRW2t Intake-F / Intake-H).
  const allDescriptions = withKernel.map(t => t.description).join(' ');
  assert.match(allDescriptions, /annotations\/comments\/reviews/);
  assert.match(allDescriptions, /annotation\.list\/read\/reply/);

  const annReadContract = {
    method: 'annotation.read',
    owner: 'annotations',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { annotationId: { type: 'string', minLength: 1 } },
      required: ['annotationId'],
    },
    outputSchema: { type: 'object' },
    definitions: {},
    requiredSkillRefs: [],
  };
  const annReplyContract = {
    method: 'annotation.reply',
    owner: 'annotations',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        annotationId: { type: 'string', minLength: 1 },
        expectedVersion: { type: 'integer', minimum: 1 },
        changeId: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1 },
      },
      required: ['annotationId', 'expectedVersion', 'changeId', 'text'],
    },
    outputSchema: { type: 'object' },
    definitions: {},
    requiredSkillRefs: [],
  };
  const annCatalog = {
    'annotation.read': { ref: digest(canonical(annReadContract)), kind: 'contract', content: annReadContract },
    'annotation.reply': { ref: digest(canonical(annReplyContract)), kind: 'contract', content: annReplyContract },
  };
  const annCalls = [];
  const annLayer = new LayeredMcp(
    { profile: 'layered-business', methods: ['annotation.read', 'annotation.reply'] },
    {
      invoke: async (method, input, ref) => {
        if (method === 'capability.index') {
          return {
            ok: true,
            value: {
              catalogRef: '2'.repeat(64),
              entries: Object.values(annCatalog).map(c => ({ id: c.content.method, owner: c.content.owner, contractRef: c.ref })),
            },
          };
        }
        if (method === 'capability.resolve') {
          const items = (input.selected ?? []).map(id => annCatalog[id]).filter(Boolean);
          return { ok: true, value: { items } };
        }
        annCalls.push({ method, input, ref });
        if (method === 'annotation.read') return { ok: true, value: { annotationId: input.annotationId, version: 3 } };
        return { ok: true, value: { annotationId: input.annotationId, version: 4, status: 'open' } };
      },
      retain: async () => {},
    },
    128,
    4194304,
    { autoResolve: true },
  );

  // Plural operation names in rho_call normalize cleanly on autoResolve while keeping rho_resolve strict.
  const callPluralRead = await annLayer.call({
    operation: 'annotations.read',
    input: { annotationId: 'note:editor-Intake' },
  });
  assert.equal(callPluralRead.ok, true);
  assert.equal(annLayer.operationOf(annCatalog['annotation.read'].ref), 'annotation.read');

  // `graph.note.reply` + `note:editor-Intake` + `body` + omitted `expectedVersion` & `changeId` succeeds in 1 shot (Intake-H-1).
  const oneShotReply = await annLayer.call({
    operation: 'graph.note.reply',
    input: { annotationId: 'note:editor-Intake', body: 'Verified shared weights.' },
  });
  assert.equal(oneShotReply.ok, true);
  const actualReplyCall = annCalls.find(c => c.method === 'annotation.reply');
  assert.ok(actualReplyCall);
  assert.equal(actualReplyCall.input.annotationId, 'editor-Intake');
  assert.equal(actualReplyCall.input.expectedVersion, 3);
  assert.equal(actualReplyCall.input.text, 'Verified shared weights.');
  assert.match(actualReplyCall.input.changeId, /^reply-editor-Intake-/);
});
