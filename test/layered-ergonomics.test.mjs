import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonical, digest } from '@rho-workspace/plugin-contracts';
import { LayeredMcp } from '../plugins/agent/dist/layered.js';
import { mcpToolsForConnection } from '../plugins/agent/dist/mcp-entry.js';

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

  // 6. mcpToolsForConnection stays compact <= 3200 B and hides rho_graph_read when RHO_DISABLE_WORK_GRAPH=1.
  const prev = process.env.RHO_DISABLE_WORK_GRAPH;
  try {
    delete process.env.RHO_DISABLE_WORK_GRAPH;
    const withGraph = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read'] });
    assert.deepEqual(withGraph.map(t => t.name), ['rho_index', 'rho_resolve', 'rho_call', 'rho_read', 'rho_graph_read']);
    assert.ok(Buffer.byteLength(JSON.stringify(withGraph)) <= 3200, `tools bytes=${Buffer.byteLength(JSON.stringify(withGraph))}`);

    process.env.RHO_DISABLE_WORK_GRAPH = '1';
    const withoutGraph = mcpToolsForConnection({ profile: 'layered-business', methods: ['graph.read'] });
    assert.deepEqual(withoutGraph.map(t => t.name), ['rho_index', 'rho_resolve', 'rho_call', 'rho_read']);
  } finally {
    if (prev === undefined) delete process.env.RHO_DISABLE_WORK_GRAPH;
    else process.env.RHO_DISABLE_WORK_GRAPH = prev;
  }
});
