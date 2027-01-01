import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { formatLabel, presentationText, setPluginMessages, uiLocale, uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { extensionLabels, zhCN } from '@rho-workspace/plugin-contracts/zh-CN';

test('language is limited to UI labels and exact catalog entries', () => {
  assert.equal(uiText('Filter'), 'Filter');
  assert.equal(uiLocale(), 'en-US');
  try {
    setPluginMessages(zhCN);
    assert.equal(uiLocale(), 'zh-CN');
    assert.equal(uiText('Filter'), '筛选');
    assert.equal(uiText('Show {0} retained lines', 12), '显示已保留的 12 行');
    assert.equal(uiText('Kept {0} of {1} output bytes.', 262144, 300012), '共输出 300012 字节，已保留 262144 字节。');
    assert.equal(uiText('Omitted {0} bytes between these sections.', 37868), '中间已省略 37868 字节。');
    assert.equal(uiText('The project had no room for an extended copy.'), '项目的额外保存空间不足。');
    for (const raw of ['constructor', '__proto__', 'Open 文件', 'data.page']) assert.equal(presentationText(raw), raw);
    assert.equal(formatLabel('{1} · {0}', ['Open', '$&{0} 深圳']), '$&{0} 深圳 · Open');
    for (const [source, target] of Object.entries(zhCN)) {
      assert.ok(target.trim(), source);
      assert.deepEqual(target.match(/\{\d+\}/g)?.sort(), source.match(/\{\d+\}/g)?.sort(), source);
    }
  } finally { setPluginMessages(); }
  assert.equal(uiText('Filter'), 'Filter');
});

test('owner presentations include Chinese copy without rewriting the declarations', async () => {
  const fields = new Set(['category', 'displayName', 'description', 'tagline', 'viewNote', 'examplePrompts', 'purpose', 'label']);
  const missing = new Set();
  function inspect(value, key) {
    if (Array.isArray(value)) value.forEach(item => inspect(item, key));
    else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) inspect(item, name);
    else if (fields.has(key) && typeof value === 'string' && value && !Object.hasOwn(zhCN, value)) missing.add(value);
  }
  const root = new URL('../plugins/', import.meta.url);
  for (const id of readdirSync(root)) {
    if (existsSync(new URL(id + '/src/presentation.ts', root))) inspect(await import(new URL(id + '/dist/presentation.js', root)));
  }
  assert.deepEqual([...missing], []);
  const manifest = JSON.parse(readFileSync(new URL('semantic-figures/rho-plugin.json', root)));
  const copy = [manifest, ...manifest.operations, ...manifest.skills, ...manifest.views]
    .flatMap(entry => [entry.title, entry.description]).filter(Boolean);
  assert.deepEqual(Object.keys(extensionLabels[manifest.id]).sort(), copy.sort());
});
