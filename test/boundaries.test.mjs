import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as contracts from '@rho-workspace/plugin-contracts';

const root = fileURLToPath(new URL('..', import.meta.url));
const owners = ['packages/contracts', ...['documents', 'files', 'r', 'requirements', 'tables', 'media', 'charts', 'agent', 'annotations', 'console', 'kernel'].map(id => 'plugins/' + id)];

test('package imports stay within their owner and declared dependencies; contracts has no capability entry', async () => {
  for (const owner of owners) {
    const folder = path.join(root, owner);
    const manifest = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'));
    const dependencies = Object.keys(manifest.dependencies ?? {});
    // Optional browser/native entries declare their selected peer modules.
    const peers = Object.keys(manifest.peerDependencies ?? {});
    for (const peer of peers) assert.equal(manifest.peerDependenciesMeta?.[peer]?.optional, true, owner + ': peer must stay optional: ' + peer);
    if (peers.length) assert.equal(manifest.exports['./ui'], './dist/ui.js', owner);
    assert.ok(dependencies.every(d => d === '@rho-workspace/plugin-contracts' || !d.startsWith('@rho-workspace/')), owner);
    const src = path.join(folder, 'src');
    for (const entry of await fs.readdir(src, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      assert.ok(entry.isFile(), 'Expected a regular source file: ' + entry.name);
      const file = path.join(entry.parentPath, entry.name);
      const name = path.relative(src, file);
      // Browser entry files (ui.tsx and its ui-*.ts/.tsx parts) may use the optional UI peers.
      const browser = name.startsWith('ui') && (name.endsWith('.tsx') || name.endsWith('.ts'));
      // This selected reader mounts only the installed dsh persistence services.
      // Keep the literal-import check below, and do not allow these peers in other entries.
      const nativePeers = owner === 'plugins/agent' && name === 'activity-reader.ts'
        ? ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-persistence-jsonl'] : [];
      const source = ts.createSourceFile(file, await fs.readFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
      function inspect(node) {
        const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
          : ts.isImportTypeNode(node) ? node.argument.literal
          : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require') ? node.arguments[0] : undefined;
        if (specifier) {
          assert.ok(ts.isStringLiteral(specifier), 'Only explicit imports: ' + file);
          const spec = specifier.text;
          if (name === 'contract.ts') assert.equal(spec, '@rho-workspace/plugin-contracts', 'Pure contract entries cannot load owner implementations or native/parser dependencies: ' + file);
          if (spec.startsWith('.')) {
            const target = path.resolve(path.dirname(file), spec);
            assert.ok(target.startsWith(folder + path.sep), file + ': ' + spec);
            if (!browser) assert.ok(!/^ui(-|\.|$)/.test(path.basename(target)), 'Headless entries cannot load the browser entry: ' + file);
          }
          else if (spec.startsWith('node:')) {
            if (owner === 'packages/contracts') assert.ok(['node:fs/promises', 'node:path', 'node:crypto'].includes(spec), 'Contracts cannot execute native processes: ' + spec);
          } else assert.ok(dependencies.some(d => spec === d || spec.startsWith(d + '/')) || (nativePeers.includes(spec) && peers.includes(spec)) || (browser && peers.some(d => !d.startsWith('@deepseek-ai/') && (spec === d || spec.startsWith(d + '/')))) || (browser && spec === 'react/jsx-runtime' && peers.includes('react')), file + ': undeclared dependency ' + spec);
        }
        ts.forEachChild(node, inspect);
      }
      inspect(source);
    }
  }
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'packages/contracts/package.json'), 'utf8'));
  assert.deepEqual(manifest.exports, {
    '.': './dist/index.js', './numeric': './dist/numeric.js', './skill-file': './dist/skill-file.js', './ui-language': './dist/ui-language.js', './zh-CN': './dist/zh-CN.js',
  });
  assert.deepEqual(manifest.dependencies ?? {}, {});
  // This is the deliberately bounded runtime surface, not an expanding catalog
  // of format validators, document state, planners or language environments.
  assert.deepEqual(Object.keys(contracts).sort(), [
    'DEFAULT_MAX_EXPONENT_ABS', 'Fault', 'MetadataFiles', 'VersionedJsonIndex', 'fileMetadata', 'atomicBytes', 'atomicJson', 'canonical',
    'compareNumericValues', 'compareParsedNumeric', 'confined', 'declarationEnvelopeSchema', 'digest', 'formatCanonicalNumeric',
    'normalizeNumericToken', 'now', 'numericSignature', 'objectSchema', 'parseExactNumeric', 'parseSkillFile', 'observeExecutable',
    'publicResource', 'readJson', 'refSchema', 'requireThat', 'roundParsedNumeric', 'stateDirectory', 'text',
    'timelineActions', 'timelineContract', 'timelineEventSchema', 'timelineLabel', 'timelineLabelChars', 'timelineOutcomes', 'validateDeclarationEnvelope', 'version'
  ].sort());
});

test('the UI can import shared contracts without a Node process global', () => {
  // Import in a fresh module graph so the headless import above cannot mask
  // top-level side effects in any of the re-exported file primitives.
  execFileSync(process.execPath, ['--input-type=module', '--eval', `
    delete globalThis.process;
    const { refSchema } = await import('@rho-workspace/plugin-contracts');
    if (refSchema.type !== 'object') throw Error('Missing shared schema');
  `], { cwd: root, stdio: 'pipe' });
});
