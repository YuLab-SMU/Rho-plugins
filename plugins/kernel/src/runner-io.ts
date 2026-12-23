import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { FigureSummary, Language, CellRecord } from './kernel-types.js';
import { fileURLToPath } from 'node:url';

export const markStart = '\x1eRHO:';
// The SHA-256 of a file's bytes, read in chunks.
export async function fileDigest(file: string) {
  const hash = createHash('sha256'); let bytes = 0;
  for await (const chunk of createReadStream(file)) { hash.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
  return { sha256: hash.digest('hex'), bytes };
}
// What an extension said of a plot, cut to the summary a cell keeps.
export function figureSummary(value: any): FigureSummary {
  const n = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0 ? x as number : 0;
  const t = (x: unknown) => typeof x === 'string' ? x.slice(0, 200) : undefined;
  const geoms = Array.isArray(value.geoms) ? value.geoms : typeof value.geoms === 'string' ? [value.geoms] : [];
  return { describer: t(value.describer) ?? 'unknown', ...(t(value.kind) ? { kind: t(value.kind) } : {}), ...(t(value.title) ? { title: t(value.title) } : {}),
    layers: n(value.layers), marks: n(value.marks), bound: n(value.bound), geoms: geoms.filter((g: unknown) => typeof g === 'string').slice(0, 32).map((g: string) => g.slice(0, 64)),
    // What the describer noticed about the figure (marks drawn elsewhere than their values, labels
    // naming other rows than the values they sit beside), so the Agent reads it with the cell.
    ...(Array.isArray(value.notes) && value.notes.length ? { notes: value.notes.filter((t: unknown) => typeof t === 'string').slice(0, 4).map((t: string) => t.slice(0, 300)) } : {}) };
}
// R on Windows sets these categories from the environment, and Windows has no C.UTF-8: given one,
// as an Agent's Git Bash gives LC_CTYPE, R warns at startup, runs in the C locale and prints
// "3 × 2" as "3 <U+00D7> 2". Without them a session takes the system's own locale, UTF-8 there.
const posixUtf8 = /^(C|POSIX)\.UTF-?8$/i, rLocale = /^LC_(ALL|CTYPE|COLLATE|TIME|MONETARY)$/;
export const windowsEnvironment = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([name, value]) => !(rLocale.test(name.toUpperCase()) && posixUtf8.test(value ?? ''))));
// On Windows a session's descriptor 3 reaches a program built on Microsoft's C runtime (Python),
// but R has no way to name it. There R opens a named pipe served here, by the name it is given in
// RHO_KERNEL_ANSWERS; the first connection is the session's and no other is taken.
export function answerPipe() {
  const name = `\\\\.\\pipe\\rho-kernel-${randomBytes(16).toString('hex')}`;
  const server = net.createServer();
  const connected = new Promise<net.Socket>(resolve => {
    server.on('connection', socket => { if (server.listening) { server.close(); resolve(socket); } else socket.destroy(); });
  });
  return new Promise<{ name: string; server: net.Server; connected: Promise<net.Socket> }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(name, () => resolve({ name, server, connected }));
  });
}
// R and Python on Windows end printed lines with \r\n; a cell keeps \n, as elsewhere. A \r that ends
// one piece waits for the next, which may begin with its \n.
export function newlines() {
  let carry = '';
  return (chunk: string, end = false) => {
    const text = carry + chunk;
    carry = !end && text.endsWith('\r') ? '\r' : '';
    return (carry ? text.slice(0, -1) : text).replace(/\r\n/g, '\n');
  };
}
export const runners: Record<Language, string> = {
  r: fileURLToPath(new URL('../runners/runner.R', import.meta.url)),
  python: fileURLToPath(new URL('../runners/runner.py', import.meta.url)),
};
export const supervisorRunner = fileURLToPath(new URL('../runners/supervisor.mjs', import.meta.url));
export const remoteShimRunner = fileURLToPath(new URL('../runners/remote-shim.py', import.meta.url));
export const id = (prefix: string) => prefix + randomBytes(8).toString('hex');
export const scopeKey = (language: Language, notebook?: string | null) => (notebook ? 'nb-' + Buffer.from(notebook, 'utf8').toString('hex') : 'project') + '-' + language;
// A path within a place's folder: relative, without parent steps (an empty one is the folder).
export const within = (relative: string, folder: boolean) => typeof relative === 'string' && relative.length <= 1024 && (folder || relative.length > 0) && !relative.startsWith('/') && !/[\0\n]/.test(relative) && !relative.split('/').includes('..');
export const ended = (state: CellRecord['state']) => !['queued', 'running'].includes(state);
// A notebook's session of one language: the project's own notebook has no identity.
export const slot = (language: Language, notebook?: string | null) => (notebook ?? '') + '|' + language;
export const languageNames: Record<Language, string> = { r: 'R', python: 'Python' };
export const sessionName = (language: Language, notebook?: string | null) => `${languageNames[language]} session${notebook ? ' of this notebook' : ''}`;
