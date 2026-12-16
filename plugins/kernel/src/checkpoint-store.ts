import * as fs from 'node:fs/promises';
import path from 'node:path';
import { digest, requireThat } from '@rho-workspace/plugin-contracts';
import { quote, type Place, type Transport } from './places.js';

// Checkpoint payloads stay on the interpreter's machine. Never download or
// unpickle a remote workspace on the client, even if the default place changes.
type Action = 'prepare' | 'read' | 'remove';
export async function checkpointDirectory(root: string, state: string, scope: string, id: string,
  remote: { place: Place; transport: Transport } | null, action: Action, timeoutMs: number) {
  requireThat(/^ckpt-[0-9a-f]{16}$/.test(id) && /^(?:project|nb-[a-f0-9]+)-(?:r|python)$/.test(scope),
    'invalid', 'Invalid checkpoint identity.');
  if (!remote) {
    let dir = state;
    for (const part of ['checkpoints', scope]) {
      dir = path.join(dir, part);
      if (action === 'prepare') await fs.mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
      const stat = await fs.lstat(dir).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (!stat && action === 'remove') return '';
      requireThat(stat?.isDirectory(), 'condition', 'The checkpoint folder is missing or linked.');
    }
    const target = path.join(dir, id);
    const st = await fs.lstat(target).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
    if (action === 'prepare') requireThat(!st, 'conflict', 'The checkpoint already exists.');
    if (action === 'read') requireThat(st?.isDirectory(), 'condition', 'The saved checkpoint directory is missing or linked.');
    if (action === 'remove') await fs.rm(target, { recursive: true, force: true });
    return target;
  }
  const { place, transport } = remote;
  const project = digest(await fs.realpath(root));
  // Only fixed tokens and restricted, generated IDs enter the POSIX command.
  // Resolve HOME remotely. Relative paths break if the cell changed directory.
  const script = [
    'set -eu', 'umask 077', 'cd "$HOME"',
    'for part in .cache rho checkpoints ' + project + ' ' + scope + '; do',
    '  test ! -L "$part"',
    action === 'prepare' ? '  mkdir -p "$part"' : action === 'remove' ? '  test -e "$part" || exit 0' : '',
    '  cd "$part"', 'done',
    'test ! -L ' + id,
    action === 'remove' ? 'rm -rf ./' + id : action === 'prepare' ? 'test ! -e ' + id : 'test -d ' + id,
    'pwd -P',
  ].join('\n');
  const result = await transport.run(place, ['sh', '-c', script], { timeoutMs, maxBytes: 8192 });
  requireThat(!result.timedOut && !result.cut && result.code === 0, 'unavailable',
    'Could not ' + action + ' the checkpoint on ' + place.label + '. Check the connection and private checkpoint directory.');
  if (action === 'remove') return '';
  const folder = result.out.toString('utf8').trimEnd().split('\n').at(-1);
  requireThat(folder?.startsWith('/') && folder.endsWith('/' + project + '/' + scope), 'condition', 'Invalid remote checkpoint folder.');
  return folder + '/' + id;
}

// A branch owns its own files. Replacing/discarding the source later must
// never strand a branch. Both paths came from checkpointDirectory above.
export async function copyCheckpoint(source: string, target: string,
  remote: { place: Place; transport: Transport } | null, timeoutMs: number, maxBytes: number) {
  if (!remote) {
    let total = 0;
    await fs.cp(source, target, { recursive: true, force: false, errorOnExist: true, filter: async file => {
      const st = await fs.lstat(file);
      requireThat(st.isFile() || st.isDirectory(), 'condition', 'A checkpoint contains a link or special file.');
      if (st.isFile()) total += st.size;
      requireThat(total <= maxBytes, 'limit', 'The checkpoint exceeds the fork byte budget.');
      return true;
    } });
    return;
  }
  const { place, transport } = remote;
  const command = [
    'set -eu', 'umask 077', 'src=' + quote(source), 'dst=' + quote(target),
    'test -d "$src" && test ! -L "$src" || exit 1',
    'test -z "$(find "$src" ! -type f ! -type d -print)"',
    'test "$(du -sk "$src" | cut -f1)" -le ' + Math.ceil(maxBytes / 1024),
    'mkdir "$dst"', 'cp -Rp "$src/." "$dst/"',
  ].join('\n');
  const result = await transport.run(place, ['sh', '-c', command], { timeoutMs, maxBytes: 8192 });
  requireThat(!result.timedOut && result.code === 0, 'unavailable', 'Could not copy the remote checkpoint within the fork budget.');
}
