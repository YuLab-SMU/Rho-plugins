import { fileMetadata } from '@rho-workspace/plugin-contracts';
import { readFileSync } from 'node:fs';
import { parseSkillFile } from '@rho-workspace/plugin-contracts';
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicJson, canonical, confined, digest, now, requireThat, stateDirectory, timelineLabel, type TimelineEvent } from '@rho-workspace/plugin-contracts';
import { ownGroup, signalGroup } from './process-group.js';
import { operationContracts } from './operations.js';
import { operationPresentation, presentation } from './presentation.js';
import type { commandStates } from './contract.js';
const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));

export type CommandState = typeof commandStates[number];
export { TerminalHost, terminalLimits, commandLimits, readTerminalCommandsCold, type CommandScreen, type TerminalCommand, type TerminalCommandState, type TerminalLimits, type TerminalRecord, type TerminalRemoteInfo, type TerminalRemoteLaunch } from './terminal.js';
export interface ConsoleRunReceipt {
  by: string;
  changeId: string;
  requestDigest: string;
  commandId: string;
  cwd: string;
  startedAt: string;
  endedAt: string | null;
  state: CommandState;
  exit: { code: number | null; signal: string | null } | null;
  pid: number | null;
  bytes: number;
  stop: { requestedAt: string; by: string } | null;
  problem: string | null;
}
export interface ConsoleRecord {
  commandId: string; changeId: string; command: string; cwd: string; by: string;
  startedAt: string; endedAt: string | null; state: CommandState;
  exit: { code: number | null; signal: string | null } | null; pid: number | null;
  bytes: number; kept: number; cut: boolean;
  stop: { requestedAt: string; by: string } | null; problem: string | null;
}
// The protected resources are the project's state folder and this machine's processes: at most
// this many records are kept (the oldest finished ones go first), this many commands run at
// once, and each keeps its first maxOutputBytes of output and its last tailBytes; a page read
// returns at most maxReadBytes. Past a limit the command is refused or its middle output is
// counted, never silently dropped.
export const consoleLimits = { maxRecords: 200, maxReceipts: 2048, maxRetiredRequests: 65536, maxRunning: 4, maxOutputBytes: 1024 * 1024, tailBytes: 64 * 1024, maxReadBytes: 64 * 1024, stopGraceMs: 3000 };
export type ConsoleLimits = typeof consoleLimits;

type RetiredCommand = Omit<ConsoleRunReceipt, 'by' | 'changeId' | 'cwd'>;
const requestKey = (by: string, changeId: string) => digest(canonical([by, changeId]));
const consoleRequestDigest = (command: string, cwd: string) => digest(canonical({ command, cwd }));

// Cold, zero-wakeup, zero-mutation read of retained Console commands in chronological order.
export async function readConsoleCommandsCold(projectRoot: string, metadata = fileMetadata): Promise<ConsoleRecord[]> {
  const resolved = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const file = path.join(resolved, '.rho', 'plugins', 'console', 'commands.json');
  const raw = await metadata.readJson<ConsoleRecord[] | null>(file, null);
  return Array.isArray(raw) ? raw.map(r => ({ ...r })) : [];
}

interface Running { child: ChildProcess; out: WriteStream; record: ConsoleRecord; tail: Buffer[]; tailSize: number; stopTimer?: NodeJS.Timeout }

// Runs the commands a person types for one project, in its folder, with their shell. A command
// keeps its identity: the same changeId returns the same record and never starts it twice. It
// runs in its own process group so Stop reaches what it started. When Rho closes, commands keep
// running; the next start records each as continuing outside Rho or, if it is gone, unknown.
// On Windows the shell is cmd.exe unless one is named; it runs on a console of its own without a
// window, and ends with Rho, while the programs it started keep running.
export class ConsoleRunner {
  private records: ConsoleRecord[] | null = null;
  private receipts: ConsoleRunReceipt[] = [];
  private retired = new Map<string, RetiredCommand>();
  private writtenRetired = 0;
  private loading?: Promise<ConsoleRecord[]>;
  private submitting: Promise<void> = Promise.resolve();
  private running = new Map<string, Running>();
  private writing: Promise<void> = Promise.resolve();
  constructor(private root: string, private options: { metadata?: typeof fileMetadata; limits?: Partial<ConsoleLimits>; shell?: string; onChange?: () => void } = {}) {}
  private get limits(): ConsoleLimits { return { ...consoleLimits, ...this.options.limits }; }
  private async folder() { return stateDirectory(this.root, '.rho/plugins/console'); }
  private upsertReceipt(record: ConsoleRecord, requestDigest?: string) {
    if (this.retired.has(requestKey(record.by, record.changeId))) return;
    const existing = this.receipts.find(r => r.changeId === record.changeId && r.by === record.by);
    const next: ConsoleRunReceipt = {
      by: record.by,
      changeId: record.changeId,
      requestDigest: requestDigest ?? existing?.requestDigest ?? consoleRequestDigest(record.command, record.cwd),
      commandId: record.commandId,
      cwd: record.cwd,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      state: record.state,
      exit: record.exit ? { ...record.exit } : null,
      pid: record.pid,
      bytes: record.bytes,
      stop: record.stop ? { ...record.stop } : null,
      problem: record.problem,
    };
    if (existing) Object.assign(existing, next);
    else this.receipts.push(next);
    const maxReceipts = Math.max(this.limits.maxReceipts, this.limits.maxRecords);
    while (this.receipts.length > maxReceipts) {
      const idx = this.receipts.findIndex(r => r.state !== 'running' && r.state !== 'continuing' && !(this.records ?? []).some(c => c.commandId === r.commandId));
      if (idx < 0) break;
      const { by, changeId, cwd: _cwd, ...retired } = this.receipts.splice(idx, 1)[0]!;
      this.retired.set(requestKey(by, changeId), retired);
    }
  }
  private load() { return this.loading ??= this.readRecords(); }
  private async readRecords() {
    const folder = await this.folder();
    const records = await (this.options.metadata ?? fileMetadata).readJson<ConsoleRecord[]>(path.join(folder, 'commands.json'), []);
    this.receipts = await (this.options.metadata ?? fileMetadata).readJson<ConsoleRunReceipt[]>(path.join(folder, 'receipts.json'), []);
    this.retired = new Map(Object.entries(await (this.options.metadata ?? fileMetadata).readJson<Record<string, RetiredCommand>>(path.join(folder, 'retired.json'), {})));
    this.writtenRetired = this.retired.size;
    this.records = records;
    // A crash can leave both copies. Count each identity once, including legacy records.
    this.receipts = this.receipts.filter(r => !this.retired.has(requestKey(r.by, r.changeId)));
    for (const r of records) this.upsertReceipt(r);
    let changed = false;
    for (const r of records) if (r.state === 'running' && !this.running.has(r.commandId)) {
      // Rho was not here when it ended, or it is still going on without Rho reading its output.
      const alive = r.pid !== null && (() => { try { process.kill(r.pid!, 0); return true; } catch { return false; } })();
      r.state = alive ? 'continuing' : 'unknown';
      r.problem = alive ? 'It was running when Rho closed and is still running; its later output is not kept.' : 'Rho closed while it ran; how it ended was not observed.';
      this.upsertReceipt(r);
      changed = true;
    }
    if (changed) await this.save();
    return records;
  }
  private save() {
    this.writing = this.writing.catch(() => {}).then(async () => {
      const folder = await this.folder();
      // Commit retired identities before dropping either the record or its full receipt.
      // An exit and the next admission can overlap these writes. Keep membership
      // fixed so a later eviction cannot land ahead of its retired identity.
      const commands = [...(this.records ?? [])], receipts = [...this.receipts];
      const size = this.retired.size;
      const file = path.join(folder, 'commands.json');
      if (this.options.metadata?.handles(file)) {
        await this.options.metadata.commit([
          { file, value: commands },
          { file: path.join(folder, 'receipts.json'), value: receipts },
          ...(size === this.writtenRetired ? [] : [{ file: path.join(folder, 'retired.json'), value: Object.fromEntries(this.retired) }]),
        ]);
        this.writtenRetired = size;
        return;
      }
      if (size !== this.writtenRetired) {
        await atomicJson(path.join(folder, 'retired.json'), Object.fromEntries(this.retired));
        this.writtenRetired = size;
      }
      await atomicJson(path.join(folder, 'commands.json'), commands);
      if (receipts.length) await atomicJson(path.join(folder, 'receipts.json'), receipts);
    });
    return this.writing;
  }
  private changed() { this.options.onChange?.(); }
  private shell() {
    // A Unix shell named in SHELL (/usr/bin/bash under Git Bash) is not a Windows path.
    if (process.platform === 'win32') return this.options.shell ?? process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    const chosen = this.options.shell ?? process.env.SHELL ?? '/bin/sh';
    return path.isAbsolute(chosen) ? chosen : '/bin/sh';
  }

  async retainedCommands(): Promise<ConsoleRecord[]> {
    const records = await this.load();
    return records.map(r => {
      const run = this.running.get(r.commandId);
      return run ? { ...r, bytes: run.record.bytes, kept: run.record.kept, cut: run.record.cut } : { ...r };
    });
  }

  async list(limit = 50) {
    const records = await this.load();
    const live = (r: ConsoleRecord) => { const run = this.running.get(r.commandId); return run ? { ...r, bytes: run.record.bytes, kept: run.record.kept, cut: run.record.cut } : r; };
    const ordered = [...records].reverse();
    return { commands: ordered.slice(0, limit).map(live), omitted: Math.max(0, ordered.length - limit) };
  }

  // Each command as a timeline event: who ran it, while it ran, in which folder and how it ended.
  // A command still going on outside Rho is running; one that never started failed.
  async events(limit = 200) {
    const records = await this.load();
    const outcome = (r: ConsoleRecord): TimelineEvent['outcome'] => r.state === 'running' || r.state === 'continuing' ? 'running' : r.state === 'stopped' ? 'stopped' : r.state === 'unknown' ? 'unknown'
      : r.state === 'exited' && r.exit?.code === 0 ? 'done' : 'failed';
    const events = [...records].reverse().slice(0, limit).map((r): TimelineEvent => ({ id: r.commandId, by: r.by, action: 'run', label: timelineLabel(r.command, 'A command'),
      where: r.cwd ? 'Console in ' + r.cwd : 'Console', startedAt: r.startedAt, endedAt: r.endedAt, outcome: outcome(r) }));
    return { events, omitted: Math.max(0, records.length - limit) };
  }

  run(input: { command: string; cwd?: string; changeId: string; by: string }) {
    // Serialize admission through spawn. Running commands still execute concurrently.
    const next = this.submitting.then(() => this.submit(input));
    this.submitting = next.then(() => {}, () => {});
    return next;
  }

  private async submit(input: { command: string; cwd?: string; changeId: string; by: string }) {
    const records = await this.load();
    const cwd = input.cwd ?? '';
    const reqDigest = consoleRequestDigest(input.command, cwd);
    const known = records.find(r => r.changeId === input.changeId && r.by === input.by);
    if (known) {
      requireThat(known.command === input.command && known.cwd === cwd, 'conflict', 'This change identity already names a different command.');
      await this.writing.catch(() => this.save());
      return { ...known };
    }
    const receipt = this.receipts.find(r => r.changeId === input.changeId && r.by === input.by)
      ?? this.retired.get(requestKey(input.by, input.changeId));
    if (receipt) {
      requireThat(receipt.requestDigest === reqDigest, 'conflict', 'This change identity already names a different command.');
      return {
        commandId: receipt.commandId,
        changeId: input.changeId,
        command: input.command,
        cwd,
        by: input.by,
        startedAt: receipt.startedAt,
        endedAt: receipt.endedAt,
        state: receipt.state,
        exit: receipt.exit ? { ...receipt.exit } : null,
        pid: receipt.pid,
        bytes: receipt.bytes,
        kept: 0,
        cut: receipt.bytes > 0,
        stop: receipt.stop ? { ...receipt.stop } : null,
        problem: receipt.problem,
      };
    }
    requireThat(this.retired.size + this.receipts.length < this.limits.maxRetiredRequests +
      Math.max(this.limits.maxReceipts, this.limits.maxRecords), 'limit',
      'Console request history is full. Increase maxRetiredRequests before submitting a new command.',
      { limit: 'maxRetiredRequests', maximum: this.limits.maxRetiredRequests });
    requireThat(input.command.trim().length > 0 && input.command.length <= 4096, 'invalid', 'Type a command of at most 4096 characters.');
    requireThat(this.running.size < this.limits.maxRunning, 'limit', `At most ${this.limits.maxRunning === 1 ? 'one command runs' : this.limits.maxRunning + ' commands run'} at once. Stop one or wait for it to end.`, { limit: 'maxRunning', maximum: this.limits.maxRunning });
    const folder = cwd ? await confined(this.root, cwd) : await fs.realpath(this.root);
    requireThat((await fs.stat(folder)).isDirectory(), 'invalid', 'Run a command in a folder of this project.');
    // The oldest finished records make room; request identity receipts survive record eviction.
    while (records.length >= this.limits.maxRecords) {
      const index = records.findIndex(r => r.state !== 'running' && r.state !== 'continuing');
      requireThat(index >= 0, 'limit', 'The console record is full of running commands.', { limit: 'maxRecords' });
      const [old] = records.splice(index, 1);
      this.upsertReceipt(old!);
      await fs.rm(path.join(await this.folder(), old!.commandId + '.log'), { force: true });
    }
    const record: ConsoleRecord = { commandId: 'c-' + randomBytes(8).toString('hex'), changeId: input.changeId, command: input.command, cwd, by: input.by, startedAt: now(), endedAt: null, state: 'running', exit: null, pid: null, bytes: 0, kept: 0, cut: false, stop: null, problem: null };
    records.push(record);
    this.upsertReceipt(record, reqDigest);
    // A process exit between spawn and the PID update must leave a known request.
    try { await this.save(); }
    catch (error) {
      record.state = 'not-started'; record.endedAt = now(); record.problem = 'The command could not be saved. Nothing started.';
      this.upsertReceipt(record);
      throw error;
    }
    const log = path.join(await this.folder(), record.commandId + '.log');
    const out = createWriteStream(log, { flags: 'wx', mode: 0o600 });
    const shell = this.shell(), name = path.basename(shell).toLowerCase().replace(/\.exe$/, ''), login = name === 'zsh' || name === 'bash';
    // cmd.exe takes the command as Node's own exec gives it: unquoted once by /s, as typed.
    const cmd = name === 'cmd', args = cmd ? ['/d', '/s', '/c', `"${input.command}"`] : [login ? '-lc' : '-c', input.command];
    let child: ChildProcess;
    try {
      child = spawn(shell, args, { cwd: folder, ...ownGroup, windowsVerbatimArguments: cmd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    } catch (error) {
      record.state = 'not-started'; record.endedAt = now(); record.problem = error instanceof Error ? error.message : 'The command could not be started.';
      this.upsertReceipt(record);
      out.end(); await this.save(); this.changed(); return { ...record };
    }
    record.pid = child.pid ?? null;
    this.upsertReceipt(record);
    const running: Running = { child, out, record, tail: [], tailSize: 0 };
    this.running.set(record.commandId, running);
    const take = (chunk: Buffer) => {
      record.bytes += chunk.length;
      const room = this.limits.maxOutputBytes - record.kept;
      if (room > 0) { const part = chunk.subarray(0, room); out.write(part); record.kept += part.length; }
      if (chunk.length > Math.max(0, room)) {
        record.cut = true;
        const rest = room > 0 ? chunk.subarray(room) : chunk;
        running.tail.push(rest); running.tailSize += rest.length;
        while (running.tailSize - (running.tail[0]?.length ?? 0) >= this.limits.tailBytes) running.tailSize -= running.tail.shift()!.length;
      }
    };
    child.stdout?.on('data', take); child.stderr?.on('data', take);
    child.on('error', error => { record.problem = error.message; });
    child.on('close', (code, signal) => {
      clearTimeout(running.stopTimer);
      if (record.cut) {
        const tail = Buffer.concat(running.tail), shown = tail.subarray(Math.max(0, tail.length - this.limits.tailBytes));
        const note = Buffer.from(`\n… ${(record.bytes - record.kept - shown.length).toLocaleString('en-US')} bytes not kept …\n`);
        out.write(note); out.write(shown); record.kept += note.length + shown.length;
      }
      out.end();
      record.endedAt = now(); record.exit = { code, signal };
      record.state = record.stop ? 'stopped' : record.pid === null ? 'not-started' : 'exited';
      this.upsertReceipt(record);
      this.running.delete(record.commandId);
      void this.save().then(() => this.changed(), () => {});
    });
    const started = { ...record };
    await this.save(); this.changed();
    return started;
  }

  async output(commandId: string, offset = 0, maxBytes = this.limits.maxReadBytes) {
    const records = await this.load();
    const record = records.find(r => r.commandId === commandId);
    requireThat(record, 'not_found', 'This command is not in the console record.');
    requireThat(maxBytes > 0 && maxBytes <= this.limits.maxReadBytes, 'limit', `Read at most ${this.limits.maxReadBytes} bytes of output at a time.`, { limit: 'maxReadBytes', maximum: this.limits.maxReadBytes });
    const file = path.join(await this.folder(), commandId + '.log');
    const handle = await fs.open(file, 'r').catch(() => null);
    if (!handle) return { text: '', offset, nextOffset: offset, more: false, kept: 0, running: this.running.has(commandId) };
    try {
      const size = (await handle.stat()).size;
      const start = Math.min(offset, size), length = Math.min(maxBytes, size - start);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      // A page ends on a whole character; the next one starts where this one stopped.
      let end = length;
      if (start + length < size) {
        let lead = end - 1;
        while (lead >= 0 && end - lead < 4 && (buffer[lead]! & 0xc0) === 0x80) lead--;
        const byte = lead >= 0 ? buffer[lead]! : 0, need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
        if (lead >= 0 && end - lead < need) end = lead;
      }
      return { text: buffer.subarray(0, end).toString('utf8'), offset: start, nextOffset: start + end, more: start + end < size, kept: size, running: this.running.has(commandId) };
    } finally { await handle.close(); }
  }

  async stop(commandId: string, by: string) {
    const records = await this.load();
    const record = records.find(r => r.commandId === commandId);
    requireThat(record, 'not_found', 'This command is not in the console record.');
    const running = this.running.get(commandId);
    if (!running || record.stop) return { ...record };
    record.stop = { requestedAt: now(), by };
    // Windows reuses a process id soon, so a shell that has ended is not signalled there.
    const signal = (name: 'SIGTERM' | 'SIGKILL') => {
      if (record.pid && !(process.platform === 'win32' && (running.child.exitCode !== null || running.child.signalCode !== null))) void signalGroup(record.pid, name);
    };
    signal('SIGTERM');
    running.stopTimer = setTimeout(() => signal('SIGKILL'), this.limits.stopGraceMs);
    await this.save(); this.changed();
    return { ...record };
  }

  // Closing stops reading output; the commands themselves are left running (see above).
  async close() {
    await this.submitting;
    for (const run of this.running.values()) { clearTimeout(run.stopTimer); run.child.stdout?.removeAllListeners(); run.child.stderr?.removeAllListeners(); run.child.removeAllListeners(); run.out.end(); }
    this.running.clear();
    await this.writing;
  }
}

const content = readSkillFile(new URL('../skills/console-workspace/SKILL.md', import.meta.url)).body;
export const plugin = { entryVersion: '1.0' as const, id: 'console', package: '@rho-workspace/plugin-console', version: '0.3.0', requires: [] as string[], capabilities: ['console'], presentation, timeline: 'console.events',
  operations: Object.entries(operationContracts).map(([method, contract]) => ({ method, presentation: operationPresentation[method as keyof typeof operationPresentation], version: '2.0' as const, ...structuredClone(contract), requires: [...contract.requires] })),
  skills: [{ id: 'console.workspace', version: '1.0', content, digest: digest(content), presentation: { displayName: 'Console', description: 'Explains what the console records, and how an Agent reads and types in a terminal.' },
    intent: 'Read the commands the person ran and how they ended.', requires: ['console.list', 'console.output'],
    example: { method: 'console.list', input: { limit: 20 } },
    failureRecipes: [{ kind: 'limit', message: 'Too many commands are running.', next: 'Stop one or wait for it to end, then run again with a new changeId.' }],
    verify: { command: 'npm run test:console', description: 'Runs, reads and stops commands and keeps their identity across a lost response and a restart.' } }],
};
