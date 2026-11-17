import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { digest, parseSkillFile } from '@rho-workspace/plugin-contracts';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const ids = ['documents', 'files', 'r', 'requirements', 'tables', 'media', 'charts', 'agent', 'annotations', 'console', 'kernel', 'figures', 'skills'];

test('every declared plugin Skill is a shipped SKILL.md source', async () => {
  for (const id of ids) {
    const module = await import(path.join(root, 'plugins', id, 'dist', 'index.js'));
    const packageJson = JSON.parse(await fs.readFile(path.join(root, 'plugins', id, 'package.json'), 'utf8'));
    assert.ok(packageJson.files.includes('skills'), `${id} package includes skills`);
    for (const skill of module.plugin.skills) {
      const name = skill.id.replaceAll('.', '-');
      const file = path.join(root, 'plugins', id, 'skills', name, 'SKILL.md');
      const parsed = parseSkillFile(file, await fs.readFile(file, 'utf8'));
      assert.equal(parsed.name, name);
      assert.equal(parsed.body, skill.content, `${skill.id} is loaded from its canonical body`);
      assert.equal(digest(parsed.body), skill.digest, `${skill.id} digest matches its canonical body`);
    }
  }
});
