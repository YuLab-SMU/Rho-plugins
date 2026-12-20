import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plotInstallCode, plotInstallRequest, plotPackages } from '../plugins/kernel/dist/plot-install.js';

const diagnostic = names => `Install ${names} in this session's library to make plots like this one selectable.`;
const active = { language: 'r', sessionId: 's-0000000000000001', pid: 452, state: 'idle', notebook: 'analysis', place: { placeId: 'cluster' } };

test('only known CRAN packages in the figure diagnostic may enter an installation cell', () => {
  assert.deepEqual(plotPackages('r', diagnostic('svglite')), ['svglite']);
  assert.deepEqual(plotPackages('r', diagnostic('svglite, gridGraphics, xml2')), ['gridGraphics', 'svglite', 'xml2']);
  for (const text of [diagnostic('svglite, arbitrary'), diagnostic('svglite"); quit()'), 'Install svglite', diagnostic('svglite') + '\nprint(1)']) {
    assert.deepEqual(plotPackages('r', text), []);
  }
  assert.deepEqual(plotPackages('python', diagnostic('svglite')), []);
  assert.throws(() => plotInstallCode(['other'], 123));
  assert.throws(() => plotInstallCode(['svglite'], '1; quit()'));
});

test('a plot install targets the original R notebook and reuses its identity until a recorded attempt', () => {
  const request = (overrides, cells = []) => plotInstallRequest({ ...active, ...overrides }, ['svglite'], cells);
  for (const state of [{ language: 'python' }, { state: 'ended' }, { pid: null }]) assert.equal(request(state), null);
  const { input } = request({});
  assert.equal(input.notebook, active.notebook);
  assert.equal(input.place, active.place.placeId);
  assert.equal(input.changeId, request({}).input.changeId);
  assert.match(input.code, /Sys.getpid\(\) != 452/);
  assert.match(input.code, /R_LIBS_USER/);
  assert.match(input.code, /loadNamespace\(pkg\)/);
  assert.notEqual(input.changeId, request({ sessionId: 's-0000000000000002' }).input.changeId);
  const error = { ...input, sessionId: active.sessionId, cellId: 'k-0000000000000001', state: 'error', by: 'browser:local' };
  assert.equal(request({}, [{ ...error, by: 'agent:x' }]).last, undefined);
  assert.equal(request({}, [error]).last, error);
  assert.notEqual(input.changeId, request({}, [error]).input.changeId);
  const local = request({ place: null, notebook: undefined });
  assert.equal(local.input.place, 'local');
  assert.equal('notebook' in local.input, false);
});
