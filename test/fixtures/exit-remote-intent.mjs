import { KernelHost } from '@rho-workspace/plugin-kernel';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';

const [root, ssh] = process.argv.slice(2);
const host = new KernelHost(root, { keepSessions: true, ssh });
const by = 'browser:local', language = 'python';
await host.setPlace({ place: { placeId: 'hpc', label: 'Test', destination: 'hpc', folder: '~/proj' }, use: { python: 'hpc' } }, by);
const warm = await host.run({ language, by, changeId: 'warm', code: 'v=41', waitMs: 15000 });
if (warm.cell.state !== 'done') throw Error(JSON.stringify(warm.cell));
const rename = fs.rename;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (to === path.join(root, '.rho/plugins/kernel/state.json') &&
      JSON.parse(await fs.readFile(to, 'utf8')).cells.some(c => c.changeId === 'intent' && c.state === 'running')) process.exit(42);
};
syncBuiltinESMExports();
await host.run({ language, by, changeId: 'intent', code: "open('old','a').write('x')", waitMs: 10000 });
await host.close({ detach: false });
process.exit(1);
