import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  buildFrameGuardScript,
  createSelectionChannelController,
  parsePageFragment as htmlParsePageFragment,
  projectPath as htmlProjectPath,
  resolveProjectLink as htmlResolveProjectLink,
  selectionBridgeScript,
} from '@rho-workspace/plugin-html/page';
import {
  parsePageFragment as mdParsePageFragment,
  projectPath as mdProjectPath,
  renderMarkdown,
  resolveProjectLink as mdResolveProjectLink,
} from '@rho-workspace/plugin-markdown/render';

const flush = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

// Minimal sandboxed iframe harness executing the real selectionBridgeScript in an isolated VM
// context wired to the host controller through a native MessageChannel.
function mountBridgeFrame(controller, identity, { origin = 'null', source = {} } = {}) {
  const listeners = new Map();
  const posted = [];
  const sandbox = {
    MessageChannel,
    setTimeout,
    clearTimeout,
    addEventListener(name, fn) {
      let list = listeners.get(name);
      if (!list) { list = []; listeners.set(name, list); }
      list.push(fn);
    },
    parent: {
      postMessage(data, _targetOrigin, transfer) {
        posted.push({ data, transfer });
        if (data?.type === 'rho-panel-ready') {
          controller.connectPort({
            source,
            origin,
            data,
            port: transfer?.[0] ?? null,
          });
        }
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(selectionBridgeScript(identity), sandbox);
  return {
    source,
    window: sandbox,
    posted,
    dispatch(name, event) {
      for (const fn of listeners.get(name) ?? []) fn(event);
    },
  };
}

test('initial generation connects and relays user-gesture selection', async () => {
  const received = [];
  const tokens = ['tok-gen-1'];
  const controller = createSelectionChannelController({
    viewId: 'view-panel-1',
    enabled: true,
    createToken: () => tokens.shift() ?? 'unexpected',
    onSelection: (payload, identity) => received.push({ payload, identity }),
  });

  const win1 = { id: 'iframe-win-1' };
  const identity1 = controller.onFrameReady({ source: win1, origin: 'null' });
  assert.deepEqual(identity1, {
    viewId: 'view-panel-1',
    windowId: 'w1',
    pageGeneration: 1,
    token: 'tok-gen-1',
  });
  assert.equal(controller.isConnected(), false);

  const frame1 = mountBridgeFrame(controller, identity1, { source: win1 });
  assert.equal(controller.isConnected(), true);
  assert.equal(frame1.posted.length, 1);
  assert.equal(frame1.posted[0].data.type, 'rho-panel-ready');

  // Secrets stay inside the bridge closure and window.rho cannot be overwritten.
  assert.equal(Object.keys(frame1.window).includes('token'), false);
  assert.equal(Object.keys(frame1.window).includes('channel'), false);
  assert.throws(() => { frame1.window.rho.select = () => {}; }, TypeError);

  // Trusted user click relays selection cleanly.
  frame1.dispatch('click', { isTrusted: true });
  frame1.window.rho.select(['南', '西'], 'region=south-west');
  await flush();

  assert.equal(received.length, 1);
  assert.deepEqual(received[0].payload, { items: ['南', '西'], filter: 'region=south-west' });
  assert.deepEqual(received[0].identity, identity1);

  // Clearing selection sends empty items array; oversized selection sends null.
  frame1.dispatch('click', { isTrusted: true });
  frame1.window.rho.select([]);
  frame1.dispatch('click', { isTrusted: true });
  frame1.window.rho.select(Array(65).fill('item'));
  await flush();

  assert.deepEqual(received[1].payload, { items: [], filter: undefined });
  assert.equal(received[2].payload, null);

  controller.dispose();
});

test('remount or split creates a new generation + token, revokes old port, and relays 3/3 selections', async () => {
  const received = [];
  const cleared = [];
  let seq = 0;
  const controller = createSelectionChannelController({
    viewId: 'view-split',
    enabled: true,
    createToken: () => `tok-${++seq}`,
    onSelection: (payload, identity) => received.push({ payload, identity }),
    onClear: () => cleared.push(true),
  });

  // Initial mount before split: select A, then clear.
  const win0 = { name: 'before-split' };
  const id0 = controller.onFrameReady({ source: win0, origin: 'null' });
  const frame0 = mountBridgeFrame(controller, id0, { source: win0 });
  frame0.dispatch('click', { isTrusted: true });
  frame0.window.rho.select(['甲-1', '甲-2'], 'before-split');
  await flush();
  assert.deepEqual(received.at(-1)?.payload, { items: ['甲-1', '甲-2'], filter: 'before-split' });

  frame0.dispatch('click', { isTrusted: true });
  frame0.window.rho.select([]);
  await flush();
  assert.deepEqual(received.at(-1)?.payload, { items: [], filter: undefined });

  // Simulate 3 consecutive split/remount cycles (new iframe contentWindow each time).
  const oldFrames = [frame0];
  for (let round = 1; round <= 3; round++) {
    const nextWin = { name: `split-${round}` };
    const nextId = controller.onFrameReady({ source: nextWin, origin: 'null' });
    assert.ok(nextId, `round ${round} should mint a fresh generation`);
    assert.equal(nextId.pageGeneration, round + 1);
    assert.equal(nextId.token, `tok-${round + 1}`);
    assert.notEqual(nextId.windowId, oldFrames.at(-1).posted[0].data.windowId);
    // Split/remount revokes old port without emitting a spurious clear event.
    assert.equal(cleared.length, 0);
    assert.equal(controller.isConnected(), false);

    const nextFrame = mountBridgeFrame(controller, nextId, { source: nextWin });
    assert.equal(controller.isConnected(), true);

    nextFrame.dispatch('click', { isTrusted: true });
    nextFrame.window.rho.select([`乙-${round}`], `round=${round}`);
    await flush();

    assert.deepEqual(received.at(-1)?.payload, { items: [`乙-${round}`], filter: `round=${round}` });
    assert.equal(received.at(-1)?.identity.pageGeneration, round + 1);
    assert.equal(received.at(-1)?.identity.token, `tok-${round + 1}`);
    oldFrames.push(nextFrame);
  }

  // Attempting to send from any earlier generation after splits is silently ignored.
  const countBefore = received.length;
  for (const stale of oldFrames.slice(0, -1)) {
    stale.dispatch('click', { isTrusted: true });
    stale.window.rho.select(['STALE-OLD-FRAME']);
  }
  await flush();
  assert.equal(received.length, countBefore);

  controller.dispose();
  assert.equal(cleared.length, 1);
});

test('late messages on old/revoked ports or with wrong generation/token are strictly dropped', async () => {
  const received = [];
  const closedPorts = [];
  let seq = 0;
  const controller = createSelectionChannelController({
    viewId: 'view-late',
    enabled: true,
    createToken: () => `tok-${++seq}`,
    onSelection: payload => received.push(payload),
  });

  // Use a controllable mock port to simulate a late callback firing even after close().
  const makeMockPort = label => {
    let savedHandler = null;
    const port = {
      _onmessage: null,
      get onmessage() { return this._onmessage; },
      set onmessage(fn) {
        this._onmessage = fn;
        if (fn) savedHandler = fn;
      },
      close() { closedPorts.push(label); },
      deliverDirect(data) { savedHandler?.({ data }); },
    };
    return port;
  };

  const win1 = { id: 1 };
  const id1 = controller.onFrameReady({ source: win1, origin: 'null' });
  const port1 = makeMockPort('port-1');
  assert.equal(controller.connectPort({
    source: win1,
    origin: 'null',
    data: { type: 'rho-panel-ready', viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: id1.token },
    port: port1,
  }), true);

  // Move to generation 2 (split/remount) -> port-1 must be explicitly closed.
  const win2 = { id: 2 };
  const id2 = controller.onFrameReady({ source: win2, origin: 'null' });
  assert.deepEqual(closedPorts, ['port-1']);
  assert.equal(port1.onmessage, null);

  const port2 = makeMockPort('port-2');
  assert.equal(controller.connectPort({
    source: win2,
    origin: 'null',
    data: { type: 'rho-panel-ready', viewId: id2.viewId, windowId: id2.windowId, generation: id2.pageGeneration, token: id2.token },
    port: port2,
  }), true);

  // Establish valid current selection on generation 2.
  port2.deliverDirect({
    viewId: id2.viewId,
    windowId: id2.windowId,
    generation: id2.pageGeneration,
    token: id2.token,
    payload: { items: ['current-gen-2'] },
  });
  assert.deepEqual(received, [{ items: ['current-gen-2'] }]);

  // 1) Late message delivered via old port-1's captured handler -> MUST NOT overwrite.
  port1.deliverDirect({
    viewId: id1.viewId,
    windowId: id1.windowId,
    generation: id1.pageGeneration,
    token: id1.token,
    payload: { items: ['stale-from-port-1'] },
  });

  // 2) Mismatched token / generation / windowId / viewId / missing payload on live port-2 -> MUST NOT overwrite.
  port2.deliverDirect({ viewId: id2.viewId, windowId: id2.windowId, generation: id2.pageGeneration, token: id1.token, payload: { items: ['wrong-token'] } });
  port2.deliverDirect({ viewId: id2.viewId, windowId: id2.windowId, generation: id1.pageGeneration, token: id2.token, payload: { items: ['wrong-gen'] } });
  port2.deliverDirect({ viewId: id2.viewId, windowId: id1.windowId, generation: id2.pageGeneration, token: id2.token, payload: { items: ['wrong-win'] } });
  port2.deliverDirect({ viewId: 'other-view', windowId: id2.windowId, generation: id2.pageGeneration, token: id2.token, payload: { items: ['wrong-view'] } });
  port2.deliverDirect({ viewId: id2.viewId, windowId: id2.windowId, generation: id2.pageGeneration, token: id2.token });
  port2.deliverDirect({ items: ['raw-unwrapped'] });

  assert.deepEqual(received, [{ items: ['current-gen-2'] }]);

  controller.dispose();
  assert.deepEqual(closedPorts, ['port-1', 'port-2']);
});

test('duplicate connect in same generation, wrong origin, and spoofed ready are rejected', async () => {
  const received = [];
  const closed = [];
  let visible = true;
  let seq = 0;
  const controller = createSelectionChannelController({
    viewId: 'view-guard',
    enabled: true,
    createToken: () => `tok-${++seq}`,
    isActiveWindow: () => visible,
    onSelection: payload => received.push(payload),
  });

  const makePort = name => ({ onmessage: null, close() { closed.push(name); } });

  // Non-null origin on rho-html-ready is rejected.
  const win1 = { id: 1 };
  assert.equal(controller.onFrameReady({ source: win1, origin: 'https://evil.example' }), null);

  const id1 = controller.onFrameReady({ source: win1, origin: 'null' });
  assert.ok(id1);

  // Spoofed rho-html-ready from the exact same already-loaded window must NOT mint a new token.
  assert.equal(controller.onFrameReady({ source: win1, origin: 'null' }), null);
  assert.deepEqual(controller.current(), id1);

  // Bad handshakes BEFORE legitimate connect are rejected (and their ports closed) without breaking the generation.
  assert.equal(controller.connectPort({
    source: win1,
    origin: 'https://evil.example',
    data: { type: 'rho-panel-ready', viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: id1.token },
    port: makePort('bad-origin'),
  }), false);
  assert.equal(controller.connectPort({
    source: { id: 'other-win' },
    origin: 'null',
    data: { type: 'rho-panel-ready', viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: id1.token },
    port: makePort('bad-source'),
  }), false);
  assert.equal(controller.connectPort({
    source: win1,
    origin: 'null',
    data: { type: 'rho-panel-ready', viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: 'wrong-token' },
    port: makePort('bad-token'),
  }), false);
  assert.deepEqual(closed, ['bad-origin', 'bad-source', 'bad-token']);
  assert.equal(controller.isConnected(), false);

  // Legitimate first connect succeeds.
  const ch1 = new MessageChannel();
  assert.equal(controller.connectPort({
    source: win1,
    origin: 'null',
    data: { type: 'rho-panel-ready', viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: id1.token },
    port: ch1.port2,
  }), true);
  assert.equal(controller.isConnected(), true);

  // Duplicate connect within the same generation (even with exact matching credentials) is rejected!
  const hijackPort = makePort('duplicate-hijack');
  assert.equal(controller.connectPort({
    source: win1,
    origin: 'null',
    data: { type: 'rho-panel-ready', viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: id1.token },
    port: hijackPort,
  }), false);
  assert.ok(closed.includes('duplicate-hijack'));

  // Hidden/detached iframe (isActiveWindow === false) drops selection; visible iframe relays it.
  visible = false;
  ch1.port1.postMessage({ viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: id1.token, payload: { items: ['hidden'] } });
  await flush();
  assert.deepEqual(received, []);

  visible = true;
  ch1.port1.postMessage({ viewId: id1.viewId, windowId: id1.windowId, generation: id1.pageGeneration, token: id1.token, payload: { items: ['visible'] } });
  await flush();
  assert.deepEqual(received, [{ items: ['visible'] }]);

  ch1.port1.close();
  controller.dispose();
});

test('untrusted synthetic clicks, on-load calls, and read-only replay mode never relay to draft', async () => {
  const received = [];
  const controller = createSelectionChannelController({
    viewId: 'view-gesture',
    enabled: true,
    createToken: () => 'tok-gesture',
    onSelection: payload => received.push(payload),
  });

  const win1 = { id: 'gesture-win' };
  const id1 = controller.onFrameReady({ source: win1, origin: 'null' });
  const frame = mountBridgeFrame(controller, id1, { source: win1 });

  // 1) Calling rho.select on load without any user gesture does not publish.
  frame.window.rho.select(['on load']);

  // 2) Synthetic/untrusted click (isTrusted: false) does not publish.
  frame.dispatch('click', { isTrusted: false });
  frame.window.rho.select(['synthetic-click']);
  frame.dispatch('keydown', { isTrusted: false });
  frame.window.rho.select(['synthetic-key']);

  await flush();
  assert.deepEqual(received, []);

  // 3) Even if a page script tries to sabotage window.setTimeout after load, gesture still expires.
  frame.window.setTimeout = () => 0;
  frame.dispatch('click', { isTrusted: true });
  frame.window.rho.select(['real-click']);
  await flush();
  assert.deepEqual(received, [{ items: ['real-click'], filter: undefined }]);

  // After the gesture tick has expired, a background script call must NOT relay.
  frame.window.rho.select(['after-gesture-expired']);
  await flush();
  assert.deepEqual(received, [{ items: ['real-click'], filter: undefined }]);

  // 4) Switching to read-only replay mode (enabled = false) closes port and blocks future messages.
  controller.setEnabled(false);
  assert.equal(controller.isConnected(), false);
  frame.dispatch('click', { isTrusted: true });
  frame.window.rho.select(['during-replay']);
  await flush();
  assert.deepEqual(received, [{ items: ['real-click'], filter: undefined }]);
  controller.dispose();

  // 5) A read-only replay controller rejects all port handshakes and omits selectionBridgeScript.
  const replayReceived = [];
  const replayClosed = [];
  const replayController = createSelectionChannelController({
    viewId: 'view-replay',
    enabled: false,
    createToken: () => 'tok-replay',
    onSelection: payload => replayReceived.push(payload),
  });
  const replayWin = { id: 'replay-win' };
  const replayId = replayController.onFrameReady({ source: replayWin, origin: 'null' });
  assert.ok(replayId);
  const guardScript = buildFrameGuardScript({ identity: replayId, panel: false, themedPanel: true });
  assert.doesNotMatch(guardScript, /rho-panel-ready/);
  assert.doesNotMatch(guardScript, /window\.rho/);
  assert.equal(replayController.connectPort({
    source: replayWin,
    origin: 'null',
    data: { type: 'rho-panel-ready', viewId: replayId.viewId, windowId: replayId.windowId, generation: replayId.pageGeneration, token: replayId.token },
    port: { onmessage: null, close() { replayClosed.push(true); } },
  }), false);
  assert.equal(replayClosed.length, 1);
  assert.deepEqual(replayReceived, []);
  replayController.dispose();
});

test('Markdown and HTML link parsing extracts #page=N safely while preserving confinement and anchors', () => {
  for (const [label, resolveLink, parsePage, resolvePath] of [
    ['html', htmlResolveProjectLink, htmlParsePageFragment, htmlProjectPath],
    ['markdown', mdResolveProjectLink, mdParsePageFragment, mdProjectPath],
  ]) {
    // Positive integer #page=N extraction (case-insensitive & URL hash params).
    assert.deepEqual(resolveLink('notes.md', 'docs/paper.pdf#page=4'), { path: 'docs/paper.pdf', page: 4 }, label);
    assert.deepEqual(resolveLink('study/report.md', '../docs/paper.pdf#PAGE=12&view=FitH'), { path: 'docs/paper.pdf', page: 12 }, label);
    assert.deepEqual(resolveLink('notes.md', 'docs/paper.pdf#zoom=150&page=7&nameddest=fig2'), { path: 'docs/paper.pdf', page: 7 }, label);
    assert.deepEqual(resolveLink('notes.md', 'docs/my%20paper.pdf?raw=1#page=3'), { path: 'docs/my paper.pdf', page: 3 }, label);
    assert.deepEqual(resolveLink('sub/index.html', '/docs/paper.pdf#page=9'), { path: 'docs/paper.pdf', page: 9 }, label);

    // Filesystem path helper NEVER includes #fragment.
    assert.equal(resolvePath('notes.md', 'docs/paper.pdf#page=4'), 'docs/paper.pdf', label);

    // Confinement & traversal rejection even with valid #page=N.
    assert.equal(resolveLink('notes.md', '../secret.pdf#page=2'), null, label);
    assert.equal(resolveLink('study/notes.md', '../../etc/passwd#page=1'), null, label);
    assert.equal(resolveLink('notes.md', '%2e%2e/secret.pdf#page=2'), null, label);
    assert.equal(resolveLink('notes.md', '..\\secret.pdf#page=2'), null, label);
    assert.equal(resolveLink('notes.md', 'file:///etc/passwd#page=2'), null, label);
    assert.equal(resolveLink('notes.md', 'C:/secret.pdf#page=2'), null, label);
    assert.equal(resolveLink('notes.md', 'https://example.org/paper.pdf#page=4'), null, label);
    assert.equal(resolveLink('notes.md', '//example.org/paper.pdf#page=4'), null, label);
    assert.equal(resolveLink('notes.md', 'javascript:alert(1)#page=4'), null, label);

    // Invalid or non-page fragments are ignored without corrupting the project path.
    for (const invalid of [
      'docs/paper.pdf#page=0',
      'docs/paper.pdf#page=-3',
      'docs/paper.pdf#page=+3',
      'docs/paper.pdf#page=4.5',
      'docs/paper.pdf#page=abc',
      'docs/paper.pdf#page=4px',
      'docs/paper.pdf#page=',
      'docs/paper.pdf#page=99999999999999999999',
      'docs/paper.pdf#section-2',
      'docs/paper.pdf#mypage=4',
      'docs/paper.pdf',
    ]) {
      assert.equal(parsePage(invalid), undefined, `${label}: ${invalid}`);
      const resolved = resolveLink('notes.md', invalid);
      assert.deepEqual(resolved, { path: 'docs/paper.pdf' }, `${label}: ${invalid}`);
      assert.equal('page' in resolved, false, `${label}: ${invalid}`);
    }
  }

  // Markdown rendering preserves data-rho-page separately from data-rho-path and keeps anchors/external links intact.
  const rendered = renderMarkdown([
    '# Results',
    '',
    '[Supp Table 1](docs/paper.pdf#page=4)',
    '[Case Page](docs/paper.pdf#zoom=100&PAGE=11)',
    '[Zero](docs/paper.pdf#page=0)',
    '[Bad](docs/paper.pdf#page=abc)',
    '[Normal](docs/analysis.py)',
    '[Escape](../secret.pdf#page=2)',
    '[Anchor](#results)',
    '[Web](https://example.org/paper.pdf#page=4)',
  ].join('\n'), 'notes.md');

  assert.deepEqual(rendered.links, [
    'docs/paper.pdf',
    'docs/paper.pdf',
    'docs/paper.pdf',
    'docs/paper.pdf',
    'docs/analysis.py',
  ]);
  assert.deepEqual(rendered.linkTargets, [
    { path: 'docs/paper.pdf', page: 4 },
    { path: 'docs/paper.pdf', page: 11 },
    { path: 'docs/paper.pdf' },
    { path: 'docs/paper.pdf' },
    { path: 'docs/analysis.py' },
  ]);
  assert.match(rendered.html, /<a href="#" data-rho-path="docs\/paper\.pdf" data-rho-page="4" title="docs\/paper\.pdf#page=4">Supp Table 1<\/a>/);
  assert.match(rendered.html, /<a href="#" data-rho-path="docs\/paper\.pdf" data-rho-page="11" title="docs\/paper\.pdf#page=11">Case Page<\/a>/);
  assert.match(rendered.html, /<a href="#" data-rho-path="docs\/paper\.pdf" title="docs\/paper\.pdf">Zero<\/a>/);
  assert.match(rendered.html, /<a href="#" data-rho-path="docs\/paper\.pdf" title="docs\/paper\.pdf">Bad<\/a>/);
  assert.match(rendered.html, /<a href="#" data-rho-path="docs\/analysis\.py" title="docs\/analysis\.py">Normal<\/a>/);
  assert.match(rendered.html, /<a href="#" data-rho-outside="">Escape<\/a>/);
  assert.match(rendered.html, /<a href="#results" data-rho-anchor="results">Anchor<\/a>/);
  assert.match(rendered.html, /<a href="https:\/\/example\.org\/paper\.pdf#page=4" target="_blank" rel="noopener noreferrer">Web<\/a>/);
  assert.doesNotMatch(rendered.html, /data-rho-path="[^"]*#/);
});
