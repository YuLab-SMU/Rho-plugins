// Copied next to the consumer's node_modules so all imports resolve in isolation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';

const { id, name, version, examples, ui, contract } = JSON.parse(readFileSync(0, 'utf8'));
const pkg = JSON.parse(await readFile(new URL('./node_modules/' + name + '/package.json', import.meta.url), 'utf8'));
if (ui) {
  const descriptor = JSON.parse(await readFile(new URL('./node_modules/' + name + '/' + pkg.rho.ui, import.meta.url), 'utf8'));
  assert.deepEqual(descriptor, ui);
  assert.equal(descriptor.format, 'rho.ui-extension/1');
  const view = await import(name + descriptor.entry.slice(1));
  assert.equal(typeof view[descriptor.export], 'function');
  const { renderMarkdown } = await import(name + '/render');
  assert.match(renderMarkdown('# Installation', 'check.md').html, /<h1\b[^>]*>Installation<\/h1>/);
} else {
  const { plugin } = await import(name);
  assert.equal(plugin.id, id);
  assert.equal(plugin.package, name);
  assert.equal(plugin.version, version, name + ' descriptor version');
  assert.equal(plugin.entryVersion, '1.0');
  assert.ok(plugin.operations.length > 0);
  assert.ok(plugin.skills.length > 0);
  assert.ok(plugin.presentation.displayName);
  assert.ok(plugin.presentation.examplePrompts.length >= 3);
  assert.deepEqual(plugin.presentation.examplePrompts, examples);
  for (const entry of [...plugin.operations, ...(plugin.actions ?? []), ...(plugin.components ?? [])]) assert.ok(entry.presentation.displayName);
  for (const skill of plugin.skills) assert.equal(createHash('sha256').update(skill.content).digest('hex'), skill.digest);
  if (contract) assert.ok(Object.keys(await import(name + '/contract')).length > 0);
  if (id === 'agent') {
    const conversation = await import(name + '/conversation');
    assert.equal(typeof conversation.ClaudeAcpConversation, 'function');
    assert.equal(typeof conversation.ClaudeCliConversation, 'function');
    assert.equal(typeof (await import(name + '/mcp-probe')).probeHttpMcp, 'function');
    await access(new URL(import.meta.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js')));
  }
  if (id === 'skills') {
    const { readSkillMetadata } = await import('@rho-workspace/plugin-contracts/skill-file');
    assert.equal(readSkillMetadata('---\nname: test\n---\n').name, 'test');
  }
}
assert.equal(typeof globalThis.document, 'undefined');
