import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearLocalSkillCache,
  listLocalAgentSkills,
  localSkillLimits,
  parseSkillFrontmatter,
  readLocalAgentSkill,
} from '../plugins/agent/dist/local-skills.js';
import { SessionObserver } from '../plugins/agent/dist/session-observation.js';
import { GenericAcpConversation } from '../plugins/agent/dist/conversation.js';

const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const limits = { connectTimeoutMs: 5000, stopGraceMs: 1000, maxOutputBytes: 1024 * 1024 };

test('parseSkillFrontmatter parses single-line, multi-line block scalar, and Chinese descriptions', () => {
  const block = parseSkillFrontmatter(`---
name: get-paper
description: >
  Search and verify biomedical literature from PubMed & OpenAlex.
  触发词：下载文献、检索论文。
---

# Get Paper
`, 'fallback');
  assert.equal(block.name, 'get-paper');
  assert.match(block.description, /biomedical literature/);
  assert.match(block.description, /下载文献/);
});

test('listLocalAgentSkills & readLocalAgentSkill discover project + user skills coldly, honor home symlinks, and block outside escapes', t => {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-local-skills-')));
  t.after(() => {
    clearLocalSkillCache();
    fs.rmSync(sandbox, { recursive: true, force: true });
  });
  const home = path.join(sandbox, 'home');
  const outside = path.join(sandbox, 'outside-secret');
  const proj = path.join(sandbox, 'project');

  const writeSkill = (dir, name, desc, body = '# Body\nUse carefully.\n') => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(desc)}\n---\n\n${body}`);
  };

  // Project-scoped skill
  writeSkill(path.join(proj, '.claude/skills/cohort-rules'), 'cohort-rules', 'Always exclude QC failed cells.');
  // Shared ~/.agents/skills target (real directory) with bundled references, scripts & SVG assets
  const getPaperDir = path.join(home, '.agents/skills/get-paper');
  writeSkill(getPaperDir, 'get-paper', '下载科研文献与检索 PubMed/OpenAlex');
  fs.mkdirSync(path.join(getPaperDir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(getPaperDir, 'references/pubmed.md'), '# PubMed query rules\nUse MeSH terms.\n');
  fs.mkdirSync(path.join(getPaperDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(getPaperDir, 'scripts/check.py'), 'print("ok")\n');
  fs.mkdirSync(path.join(getPaperDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(getPaperDir, 'assets/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>');
  fs.mkdirSync(path.join(getPaperDir, 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(getPaperDir, 'agents/openai.yaml'),
    'interface:\n  icon_small: "./assets/icon.svg"\n  brand_color: "#285DE7"\n  default_prompt: "Use $get-paper to find recent papers."\n',
  );
  // Codex skill + .system skill + symlink to ~/.agents/skills/get-paper + ignored .backups
  writeSkill(path.join(home, '.codex/skills/xinye-plot'), 'xinye-plot', 'Publication-grade single-cell plotting');
  writeSkill(path.join(home, '.codex/skills/.system/skill-creator'), 'skill-creator', 'Create or update a Codex skill');
  writeSkill(path.join(home, '.codex/skills/.backups/old-skill'), 'old-skill', 'Backup copy that must be skipped');
  fs.symlinkSync(path.join(home, '.agents/skills/get-paper'), path.join(home, '.codex/skills/get-paper'));
  // WorkBuddy/CodeBuddy skill
  writeSkill(path.join(home, '.codebuddy/skills/sc-umap'), 'sc-umap', '绘制单细胞 UMAP 图');
  // Escaping symlink outside $HOME (must be refused!)
  writeSkill(path.join(outside, 'escape-skill'), 'escape-skill', 'Should never be read');
  fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'escape-skill'), path.join(home, '.claude/skills/escape-skill'));

  const result = listLocalAgentSkills(proj, { home });
  const names = result.skills.map(s => s.name);
  assert.ok(names.includes('cohort-rules'), 'project skill discovered');
  assert.ok(names.includes('xinye-plot'), 'codex skill discovered');
  assert.ok(names.includes('get-paper'), 'shared + symlinked skill discovered');
  assert.ok(names.includes('skill-creator'), 'codex .system skill discovered');
  assert.ok(names.includes('sc-umap'), 'codebuddy/workbuddy skill discovered');
  assert.ok(!names.includes('old-skill'), '.backups hidden folder ignored');
  assert.ok(!names.includes('escape-skill'), 'symlink escaping $HOME refused');

  // Deduplication aggregates agents cleanly for get-paper (in both codex & shared .agents).
  const getPaper = result.skills.find(s => s.name === 'get-paper');
  assert.ok(getPaper.agents.includes('codex'));
  assert.ok(getPaper.agents.includes('agents'));
  assert.equal(getPaper.scope, 'user');
  assert.ok(getPaper.iconDataUrl?.startsWith('data:image/svg+xml;base64,'), 'bundled SVG icon is exposed on list summary');
  assert.equal(getPaper.brandColor, '#285DE7');
  assert.equal(getPaper.defaultPrompt, 'Use $get-paper to find recent papers.');

  // Whitelist-only read returns content, package file tree, and rejects unknown/traversal ids or sibling escapes.
  const read = readLocalAgentSkill(proj, getPaper.id, { home });
  assert.ok(read);
  assert.equal(read.activeFile, 'SKILL.md');
  assert.match(read.content, /Use carefully/);
  assert.equal(read.truncated, false);
  assert.deepEqual(read.files.map(f => f.path), ['SKILL.md', 'agents/openai.yaml', 'assets/icon.svg', 'references/pubmed.md', 'scripts/check.py']);
  const refRead = readLocalAgentSkill(proj, getPaper.id, { home, file: 'references/pubmed.md' });
  assert.ok(refRead);
  assert.equal(refRead.activeFile, 'references/pubmed.md');
  assert.match(refRead.content, /MeSH terms/);
  const svgRead = readLocalAgentSkill(proj, getPaper.id, { home, file: 'assets/icon.svg' });
  assert.ok(svgRead?.dataUrl?.startsWith('data:image/svg+xml;base64,'));
  assert.equal(readLocalAgentSkill(proj, getPaper.id, { home, file: '../xinye-plot/SKILL.md' }), null);
  assert.equal(readLocalAgentSkill(proj, '../../etc/passwd', { home }), null);

  // Oversized skill truncates honestly at maxReadBytes.
  const hugeDir = path.join(home, '.codex/skills/huge-skill');
  writeSkill(hugeDir, 'huge-skill', 'Big body', 'x'.repeat(localSkillLimits.maxReadBytes + 1024));
  // Large package with > maxPackageFiles inside dist/ still keeps root SKILL.md and references/ ahead of dist/.
  const distFlood = path.join(hugeDir, 'dist');
  const refsDir = path.join(hugeDir, 'references');
  fs.mkdirSync(distFlood, { recursive: true });
  fs.mkdirSync(refsDir, { recursive: true });
  fs.writeFileSync(path.join(refsDir, 'guide.md'), '# Guide\n');
  for (let i = 0; i < localSkillLimits.maxPackageFiles + 12; i++) {
    fs.writeFileSync(path.join(distFlood, `item-${String(i).padStart(3, '0')}.txt`), 'ok\n');
  }
  clearLocalSkillCache();
  const hugeList = listLocalAgentSkills(proj, { home });
  const hugeItem = hugeList.skills.find(s => s.name === 'huge-skill');
  const hugeRead = readLocalAgentSkill(proj, hugeItem.id, { home });
  assert.equal(hugeRead.truncated, true);
  assert.ok(Buffer.byteLength(hugeRead.content, 'utf8') <= localSkillLimits.maxReadBytes);
  assert.equal(hugeRead.files[0].path, 'SKILL.md', 'root SKILL.md stays pinned at index 0 even when dist/ overflows maxPackageFiles');
  assert.ok(hugeRead.files.some(f => f.path === 'references/guide.md'), 'primary references/ files are indexed ahead of dist/');
  assert.equal(hugeRead.files.length, localSkillLimits.maxPackageFiles);
  assert.ok(hugeRead.omittedFiles >= 12);
});

test('SessionObserver retains ACP available_commands_update within maxCommands without counting as unrepresented', () => {
  const snapshots = [];
  const observer = new SessionObserver(v => snapshots.push(v), undefined, { maxCommands: 3 });
  observer.attached('sess-1');
  observer.update({
    sessionId: 'sess-1',
    update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'status', description: 'Show session status', input: null },
        { name: '$xinye-plot', description: 'Plot single-cell figures', input: null },
        { name: 'review', description: 'Review changes', input: { hint: 'optional focus' } },
        { name: '$extra-overflow', description: 'Dropped beyond limit', input: null },
      ],
    },
  }, 'live');

  const latest = snapshots.at(-1);
  assert.equal(latest.unrepresented, 0, 'available_commands_update must be represented, not dropped');
  assert.equal(latest.commands.omitted, 1);
  assert.deepEqual(latest.commands.items.map(c => [c.name, c.kind, c.hint ?? null]), [
    ['status', 'command', null],
    ['$xinye-plot', 'skill', null],
    ['review', 'command', 'optional focus'],
  ]);
});

test('GenericAcpConversation preserves leading /command at byte 0 on Turn 1 while still delivering workspace context', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rho-acp-slash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'calls.jsonl');
  const driver = new GenericAcpConversation({
    cwd: dir,
    mcpServers: [],
    limits,
    instructions: 'Use rho_graph_read before rescanning.',
    env: { ...process.env, ACP_TEST_LOG: logFile },
    command: { file: process.execPath, args: [fixture] },
  });
  try {
    const controller = new AbortController();
    const res = await driver.run({
      text: '/get-paper download PMID 12345',
      signal: controller.signal,
      event() {},
      async session() {},
      async permission() { return null; },
    });
    assert.equal(res.state, 'completed');
    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const promptCall = calls.find(c => c.kind === 'session/prompt');
    assert.equal(promptCall.text, '/get-paper download PMID 12345', 'leading /command stays at byte 0 of first prompt block');
  } finally {
    await driver.close();
  }
});
