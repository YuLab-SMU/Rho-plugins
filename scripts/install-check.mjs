// Compare this build with the same artifacts installed outside the workspace.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const source = path.resolve(process.argv[2] ?? '');
const manifest = JSON.parse(await fs.readFile(path.join(source, 'plugins.json'), 'utf8'));
const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-plugin-install-'));
const contracts = manifest.packages.find(p => p.id === 'contracts');
const report = { status: 'running', packages: [] };
const packageFacts = async id => JSON.parse(await fs.readFile(new URL('../plugins/' + id + '/package.json', import.meta.url), 'utf8'));
const agentDependencies = ['@modelcontextprotocol/sdk', '@agentclientprotocol/sdk', '@agentclientprotocol/claude-agent-acp'];
const optionalDependencies = ['csv-parse', ...agentDependencies, 'react', 'react-dom', '@codemirror/state', '@codemirror/view', 'ag-grid-community', 'ag-grid-react'];

try {
  assert.ok(contracts, 'Missing plugin contracts');
  assert.ok(manifest.selected.length > 0, 'No plugin selected for installation');
  assert.deepEqual(manifest.packages.map(p => p.id), ['contracts', ...manifest.selected]);
  for (const entry of manifest.packages) {
    assert.match(entry.id, /^[a-z][a-z0-9-]*$/);
    assert.equal(entry.package, '@rho-workspace/plugin-' + entry.id);
    assert.equal(entry.filename, path.basename(entry.filename));
    const bytes = await fs.readFile(path.join(source, entry.filename));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, entry.package + ' artifact');
  }
  for (const item of manifest.packages.filter(p => p.id !== 'contracts')) {
    const directory = path.join(root, item.id); await fs.mkdir(directory);
    const facts = await packageFacts(item.id);
    assert.equal(facts.name, item.package);
    assert.equal(facts.version, item.version, item.id + ' source package version');
    const entries = [contracts, item];
    const uiPeers = new Map();
    if (item.id === 'markdown') {
      // The Markdown view runs on the Documents editor, including its optional UI peers.
      const documents = manifest.packages.find(p => p.id === 'documents');
      assert.ok(documents, 'Pack documents alongside the Markdown view.');
      entries.push(documents);
      for (const pkg of [await packageFacts(documents.id), facts]) {
        for (const [name, version] of Object.entries(pkg.peerDependencies)) {
          if (name !== documents.package) uiPeers.set(name, version);
        }
      }
    }
    const tarballs = entries.map(entry => path.join(source, entry.filename));
    const args = ['install', '--prefix', directory, '--ignore-scripts', '--no-audit', '--no-fund',
      ...tarballs, ...Array.from(uiPeers, ([name, version]) => name + '@' + version)];
    const cli = process.env.npm_execpath;
    const installed = spawnSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, { encoding: 'utf8' });
    assert.equal(installed.status, 0, installed.error?.message ?? installed.stderr);
    for (const entry of entries) {
      const folder = path.join(directory, 'node_modules', entry.package);
      const pkg = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'));
      assert.equal(pkg.name, entry.package);
      assert.equal(pkg.version, entry.version, entry.package + ' npm version');
      assert.equal((await fs.lstat(folder)).isSymbolicLink(), false);
    }
    // Compare the installed public descriptor with this build, separately from npm's version.
    const expected = item.id === 'markdown'
      ? { ui: JSON.parse(await fs.readFile(new URL('../plugins/markdown/rho-ui.json', import.meta.url), 'utf8')) }
      : (await import(item.package)).plugin;
    const input = JSON.stringify({ id: item.id, name: item.package, version: expected.version, contract: !!facts.exports['./contract'],
      examples: expected.presentation?.examplePrompts, ui: expected.ui });
    const file = path.join(directory, 'check.mjs');
    await fs.copyFile(new URL('./installed-consumer.mjs', import.meta.url), file);
    const result = spawnSync(process.execPath, [file], { cwd: directory, encoding: 'utf8', input });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    const packages = await fs.readdir(path.join(directory, 'node_modules/@rho-workspace'));
    assert.deepEqual(packages.sort(), entries.map(p => path.basename(p.package)).sort());
    for (const dependency of optionalDependencies) {
      const exists = await fs.stat(path.join(directory, 'node_modules', dependency)).then(() => true, () => false);
      const required = dependency === 'csv-parse' ? item.id === 'tables'
        : agentDependencies.includes(dependency) ? item.id === 'agent' : uiPeers.has(dependency);
      assert.equal(exists, required, item.id + ' dependency ' + dependency);
    }
    report.packages.push({ id: item.id, packageVersion: item.version, descriptorVersion: expected.version ?? expected.ui.version, artifactSha256: item.sha256, state: 'passed' });
    process.stdout.write(item.id + ': isolated install/import passed\n');
  }
  report.status = 'passed';
} catch (e) { report.status = 'failed'; report.failure = e.message; process.exitCode = 1; }
await fs.writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
process.stdout.write(JSON.stringify({ status: report.status, report: path.join(root, 'report.json'), failure: report.failure }) + '\n');
