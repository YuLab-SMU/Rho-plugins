import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { probeHttpMcp } from '@rho-workspace/plugin-agent/mcp-probe';

async function fixture(t, mode, extra = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (mode === 'timeout') return;
    if (mode === 'legacy') {
      res.writeHead(req.method === 'GET' ? 200 : 405, { 'content-type': 'text/event-stream' });
      return res.end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    requests.push({ method, headers: req.headers, params });
    const reply = payload => {
      const msg = JSON.stringify({ jsonrpc: '2.0', id, ...payload });
      const sse = mode === 'events';
      res.writeHead(200, { 'mcp-session-id': 'session-1', 'content-type': sse ? 'text/event-stream' : 'application/json' });
      res.end(sse ? 'event: message\ndata: ' + msg + '\n\n' : msg);
    };
    if (method === 'initialize') return reply({ result: {
      protocolVersion: params.protocolVersion, capabilities: mode === 'unsupported' ? {} : { tools: {} },
      serverInfo: { name: 'fixture', version: '1.0' },
    } });
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    if (method !== 'tools/list' || mode === 'reject') return reply({ error: { code: -32600, message: 'private-data' } });
    const tool = { name: 'demo', inputSchema: { type: 'object' }, description: mode === 'long' ? 'x'.repeat(6000) : 'inspect' };
    reply({ result: { tools: mode === 'empty' ? [] : [tool], ...(mode === 'partial' ? { nextCursor: 'more' } : {}) } });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const result = await probeHttpMcp({ url: 'http://127.0.0.1:' + server.address().port, headers: { 'x-demo': 'test' },
    transport: 'http', timeoutMs: 3000, maxResponseBytes: 1024, maxTools: 80, ...extra });
  return { result, requests };
}

for (const mode of ['json', 'events']) {
  test('MCP probe completes initialization and forwards negotiated headers over ' + mode, async t => {
    const { result, requests } = await fixture(t, mode);
    assert.equal(result.ok, true);
    assert.deepEqual(requests.map(r => r.method), ['initialize', 'notifications/initialized', 'tools/list']);
    assert.equal(result.toolCount, 1);
    assert.deepEqual(result.tools, [{ name: 'demo', description: 'inspect' }]);
    for (const { headers } of requests.slice(1)) {
      assert.equal(headers['mcp-session-id'], 'session-1');
      assert.equal(headers['mcp-protocol-version'], requests[0].params.protocolVersion);
      assert.equal(headers['x-demo'], 'test');
    }
  });
}

test('empty, failed, unsupported, truncated and paged lists remain distinct', async t => {
  const { result } = await fixture(t, 'empty');
  assert.equal(result.toolCount, 0);
  for (const [mode, note] of [['unsupported', /advertise/], ['reject', /list tools/], ['long', /byte limit/], ['partial', /part of/]]) {
    const { result, requests } = await fixture(t, mode);
    assert.equal(result.ok, true);
    assert.equal(result.toolCount, undefined);
    assert.match(result.note, note);
    assert.equal(JSON.stringify(result).includes('private-data'), false);
    if (mode === 'partial') assert.equal(result.tools[0].name, 'demo');
    if (mode === 'unsupported') assert.equal(requests.length, 2);
  }
});

test('probe bounds the whole exchange and identifies legacy reachability', async t => {
  const { result } = await fixture(t, 'timeout', { timeoutMs: 100 });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out/);
  const legacy = await fixture(t, 'legacy');
  assert.equal(legacy.result.transport, 'sse');
  assert.match(legacy.result.note, /not verified/);
  assert.equal(legacy.result.toolCount, undefined);
});
