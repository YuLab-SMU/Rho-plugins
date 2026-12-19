import { readFileSync } from 'node:fs';
import { digest, requireThat } from '@rho-workspace/plugin-contracts';
import { said, type Place, type Transport } from './places.js';

// Code and file data travel separately. Never put document text in process arguments.
export const documentScript = readFileSync(new URL('../runners/remote-document.py', import.meta.url), 'utf8');
export type ServerFolder = Pick<Place, 'placeId' | 'via' | 'destination' | 'folder'>;
export interface ServerWrite { rootId: string; expected: string; content: string }

export async function transferDocument(transport: Transport, place: Place, file: string, max: number, timeoutMs: number, write?: ServerWrite) {
  const wanted = write ? digest(write.content) : '';
  const command = ['python3', '-I', '-c', documentScript, place.folder, file, String(max), write?.rootId ?? '-', write?.expected ?? '-', wanted || '-'];
  const run = await transport.run(place, command, { maxBytes: (write ? 0 : max) + 8192, timeoutMs, input: write?.content });
  const marker = '\x1eRHO\x1e', at = run.out.indexOf(marker), end = run.out.indexOf(10, at + marker.length);
  const uncertain = { writeUnconfirmed: !!write };
  const trouble = write ? 'The server did not confirm this save. Retry the same save to check the file.' : 'The server did not return a complete file.';
  requireThat(run.code === 0 && !run.cut && at >= 0 && end > at, 'unavailable', trouble + ' ' + said(run, 'Server file access'), uncertain);
  let reply;
  try { reply = JSON.parse(run.out.subarray(at + marker.length, end).toString()); } catch { /* incomplete response */ }
  const bytes = run.out.subarray(end + 1);
  requireThat(reply && reply.size === bytes.length, 'unavailable', trouble, uncertain);
  if (['limit', 'conflict', 'not_found', 'scope', 'condition', 'invalid'].includes(reply.kind)) {
    requireThat(false, reply.kind, String(reply.message), reply.kind === 'limit' ? { limit: 'maxBufferBytes', maximum: max } : {});
  }
  requireThat(reply.kind === (write ? 'saved' : 'read') && /^[a-f0-9]{64}$/.test(reply.root) &&
    (!write || reply.root === write.rootId) && reply.digest === (write ? wanted : digest(bytes)), 'unavailable', trouble, uncertain);
  return { bytes, rootId: reply.root as string };
}
