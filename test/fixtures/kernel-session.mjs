import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

export async function project() { return fs.mkdtemp(path.join(tmpdir(), 'rho-kernel-')); }
export async function settled(host, cellId, ms = 20000) {
  const until = Date.now() + ms;
  for (;;) {
    const [cell] = (await host.read(1, cellId)).cells;
    if (!['queued', 'running'].includes(cell.state)) return cell;
    if (Date.now() > until) throw new Error('The cell did not end.');
    await new Promise(r => setTimeout(r, 25));
  }
}
export const text = cell => cell.outputs.filter(o => o.text).map(o => o.text).join('');
