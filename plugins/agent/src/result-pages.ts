import * as fs from 'node:fs/promises';
import path from 'node:path';
import { digest, requireThat, stateDirectory, atomicJson } from '@rho-workspace/plugin-contracts';

export const resultLimits = { maxResultBytes: 16 * 1024 * 1024, maxRetainedBytes: 64 * 1024 * 1024, maxResults: 64 };
const bytes = (value: any) => Buffer.byteLength(JSON.stringify(value));
const shape = (value: any) => value === null ? { type: 'null' } : Array.isArray(value) ? { type: 'array', length: value.length }
  : typeof value === 'object' ? { type: 'object', length: Object.keys(value).length }
  : typeof value === 'string' ? { type: 'string', length: value.length, unit: 'utf16' } : { type: typeof value };
const escaped = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1');
const splitSurrogate = (s: string, n: number) => n > 0 && n < s.length && /[\uD800-\uDBFF]/.test(s[n - 1]!) && /[\uDC00-\uDFFF]/.test(s[n]!);

const clipTail = (text: string, maxChars: number): string => {
  if (maxChars <= 0 || !text) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  if (splitSurrogate(text, start)) start++;
  return '…' + text.slice(start);
};

function outputRetention(cell: any, previewCut: boolean, referenceState: string) {
  return {
    source: cell.cut === true ? 'partial' : cell.cut === false ? 'complete' : 'unknown',
    ...(Number.isSafeInteger(cell.bytes) ? { receivedBytes: cell.bytes } : {}),
    ...(Number.isSafeInteger(cell.kept) ? { keptBytes: cell.kept } : {}),
    ...(cell.outputRange ? { ...cell.outputRange, unit: 'utf8-bytes' } : {}),
    ...(cell.outputRetention ? { retention: cell.outputRetention } : {}),
    ...(cell.cut ? { note: 'Only the retained part of the cell output is available.' } : {}),
    previewCut, referenceState,
  };
}

function retainedText(outputs: any[], cell: any) {
  const parts: string[] = [];
  let plots = 0;
  for (const out of outputs) {
    if (out?.kind === 'plot') { plots++; continue; }
    if (typeof out?.text !== 'string' || !out.text) continue;
    if (out.offset !== undefined && out.offset === cell.outputRange?.tailStart)
      parts.push('\n… [Middle of cell output omitted] …\n');
    parts.push(out.text);
  }
  return { combined: parts.join(''), plotCount: plots };
}

function summarizeCell(cell: any, maxTextChars: number, referenceState: string): Record<string, unknown> {
  const outputs: any[] = Array.isArray(cell.outputs) ? cell.outputs : [];
  const { combined, plotCount } = retainedText(outputs, cell);
  const textTail = clipTail(combined, maxTextChars);
  const defined = Array.isArray(cell.defined) ? cell.defined.slice(0, 16) : [];
  const files = Array.isArray(cell.files) ? cell.files.slice(0, 12).map((f: any) => ({ path: f.path, how: f.how })) : [];
  return {
    outputRetention: outputRetention(cell, combined.length > maxTextChars, referenceState),
    ...(typeof cell.cellId === 'string' ? { cellId: cell.cellId } : {}),
    ...(typeof cell.state === 'string' ? { state: cell.state } : {}),
    ...(typeof cell.language === 'string' ? { language: cell.language } : {}),
    ...(cell.problem ? { problem: String(cell.problem).slice(0, 200) } : {}),
    ...(defined.length ? { defined } : {}),
    ...(files.length ? { files } : {}),
    ...(plotCount > 0 ? { plotCount } : {}),
    ...(textTail ? { textTail, textTruncated: combined.length > maxTextChars } : {}),
  };
}

function buildResultPreview(result: any, budgetBytes: number, referenceState = 'available'): Record<string, unknown> | undefined {
  if (budgetBytes < 128 || !result || typeof result !== 'object' || !result.ok) return undefined;
  const val = result.value;
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  if (val.cell && typeof val.cell === 'object') {
    let maxText = Math.min(1200, Math.max(120, budgetBytes - 320));
    while (maxText >= 0) {
      const preview = { kind: 'kernel-cell', ...summarizeCell(val.cell, maxText, referenceState) };
      if (bytes(preview) <= budgetBytes) return preview;
      if (maxText === 0) break;
      maxText = Math.floor(maxText / 2);
    }
    return undefined;
  }
  if (Array.isArray(val.cells) && val.cells.length > 0) {
    const last = val.cells[val.cells.length - 1];
    let maxText = Math.min(800, Math.max(120, budgetBytes - 360));
    while (maxText >= 0) {
      const preview = {
        kind: 'kernel-cells',
        cellCount: val.cells.length,
        ...(typeof val.omitted === 'number' ? { omitted: val.omitted } : {}),
        lastCell: last && typeof last === 'object' ? summarizeCell(last, maxText, referenceState) : null,
      };
      if (bytes(preview) <= budgetBytes) return preview;
      if (maxText === 0) break;
      maxText = Math.floor(maxText / 2);
    }
    return undefined;
  }
  const keys = Object.keys(val);
  const fields: Record<string, unknown>[] = [];
  for (const key of keys.slice(0, 20)) {
    const child = val[key];
    const entry: Record<string, unknown> = { key, path: '/value/' + escaped(key), ...shape(child) };
    if (bytes(child) <= 120) entry.value = child;
    const trial = { kind: 'object-summary', totalKeys: keys.length, fields: [...fields, entry] };
    if (bytes(trial) > budgetBytes) break;
    fields.push(entry);
  }
  return fields.length ? { kind: 'object-summary', totalKeys: keys.length, fields } : undefined;
}

// Exact observed replies, scoped to one private connection. This stores no action
// plan and cannot execute or replay anything. Capacity is reserved before a call;
// retained replies are removed only by an explicit release, including after restart.
export class ResultPages {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private root: string, private scope: string, private authorize: (operation: string) => Promise<void>, public limits = resultLimits) {}
  private directory() { return stateDirectory(this.root, '.rho-agent/results/' + this.scope); }
  private serial<T>(run: () => Promise<T>) {
    const next = this.queue.then(run); this.queue = next.catch(() => undefined); return next;
  }
  private async inventory() {
    const directory = await this.directory();
    const names = (await fs.readdir(directory)).filter(n => /^[a-f0-9]{64}\.json$/.test(n)).sort();
    const references: { ref: string; bytes: number }[] = [];
    let retained = 0;
    for (const name of names) {
      const stat = await fs.lstat(path.join(directory, name));
      requireThat(stat.isFile(), 'condition', 'Result storage changed. No operation was sent.');
      references.push({ ref: name.slice(0, -5), bytes: stat.size });
      retained += stat.size;
    }
    return { directory, references, retained };
  }
  deliver(operation: string, invoke: () => Promise<any>, maxBytes = 16384) {
    return this.serial(async () => {
      const { directory, references, retained } = await this.inventory();
      const { maxRetainedBytes, maxResults, maxResultBytes } = this.limits;
      const count = references.length, remainingBytes = Math.max(0, maxRetainedBytes - retained);
      if (count >= maxResults || remainingBytes < maxResultBytes) {
        // Lexical order is stable across process restarts. Never expose another
        // connection's results, paths, operation names or payloads here.
        const visible = references.slice(0, Math.min(64, Math.max(1, Math.floor((maxBytes - 720) / 104))));
        requireThat(false, 'limit', 'No operation was sent. Release unneeded result references before another call.', {
          limit: 'agent.results', sent: false, reason: count >= maxResults ? 'count' : 'bytes',
          maximum: maxRetainedBytes, retained, remainingBytes, maxResultBytes, maxResults,
          references: visible, remainingCount: count - visible.length,
          release: 'Call rho_read with the selected ref and release: true. Release only replies you no longer need.',
        });
      }
      const result = await invoke();
      if (bytes(result) <= maxBytes) return result;
      const record = { operation, result }, size = bytes(record) + 1, ref = digest(JSON.stringify(record));
      const failed = (reason: 'capacity' | 'unavailable') => {
        requireThat(false, reason === 'capacity' ? 'limit' : 'storage',
          'The operation replied, but its large result was not saved. Check the original request. Do not run it again.', {
            limit: 'maxResultBytes', maximum: maxResultBytes, bytes: size, observedReply: true, sent: true,
            reason, preview: buildResultPreview(result, Math.min(1536, maxBytes - 512), reason),
          });
      };
      if (size > maxResultBytes) failed('capacity');
      try { await atomicJson(path.join(directory, ref + '.json'), record); }
      catch { failed('unavailable'); }
      const envelope: any = {
        apiVersion: result.apiVersion ?? '2.0',
        ok: result.ok,
        ...(result.error ? { error: { kind: result.error.kind, message: String(result.error.message).slice(0, 240) } } : {}),
        result: { ref, bytes: size, ...shape(result) },
        complete: false,
      };
      const previewBudget = Math.min(1536, maxBytes - bytes(envelope) - 48);
      const preview = buildResultPreview(result, previewBudget);
      if (preview) {
        const candidate = { ...envelope, result: { ...envelope.result, preview } };
        if (bytes(candidate) < maxBytes) return candidate;
      }
      return envelope;
    });
  }
  retainResult(operation: string, result: any): Promise<{ ref: string; bytes: number } | null> {
    return this.serial(async () => {
      const { directory, references, retained } = await this.inventory();
      const record = { operation, result }, size = bytes(record) + 1;
      if (references.length >= this.limits.maxResults || retained + size > this.limits.maxRetainedBytes || size > this.limits.maxResultBytes) return null;
      const ref = digest(JSON.stringify(record));
      await atomicJson(path.join(directory, ref + '.json'), record);
      return { ref, bytes: size };
    });
  }
  read(input: { ref: string; path?: string; offset?: number; limit?: number; maxBytes?: number; release?: boolean }) {
    return this.serial(() => this.readRetained(input));
  }
  private async readRetained(input: Parameters<ResultPages['read']>[0]) {
    requireThat(/^[a-f0-9]{64}$/.test(input.ref), 'invalid', 'Invalid result reference.');
    const file = path.join(await this.directory(), input.ref + '.json');
    let record: { operation: string; result: any };
    try {
      requireThat((await fs.lstat(file)).isFile() && (await fs.stat(file)).size <= this.limits.maxResultBytes, 'limit', 'Retained response exceeds the selected budget.');
      record = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
      requireThat(false, 'not_found', 'This result is unavailable in this connection. Observe the original request; never execute it again to recreate a result reference.');
    }
    requireThat(digest(JSON.stringify(record)) === input.ref, 'condition', 'Retained response integrity changed.');
    if (input.release) { await fs.unlink(file); return { released: input.ref }; }
    await this.authorize(record.operation);
    const rawPointer = input.path ?? '', offset = input.offset ?? 0, limit = input.limit ?? 20, maxBytes = input.maxBytes ?? 16384;
    requireThat(rawPointer === '' || rawPointer.startsWith('/'), 'invalid', 'Select a JSON pointer beginning with /.');
    let pointer = rawPointer;
    if (pointer !== '' && record.result && typeof record.result === 'object' && !Array.isArray(record.result)) {
      const firstRaw = pointer.slice(1).split('/')[0]!;
      if (!/~(?![01])/.test(firstRaw)) {
        const firstKey = firstRaw.replaceAll('~1', '/').replaceAll('~0', '~');
        const innerVal = record.result.value;
        if (!Object.hasOwn(record.result, firstKey) && innerVal && typeof innerVal === 'object' && !Array.isArray(innerVal) && Object.hasOwn(innerVal, firstKey)) {
          pointer = '/value' + pointer;
        }
      }
    }
    let value = record.result;
    for (const part of pointer === '' ? [] : pointer.slice(1).split('/')) {
      requireThat(!/~(?![01])/.test(part), 'invalid', 'Invalid JSON pointer escape.');
      const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) {
        const details: Record<string, unknown> = { path: pointer, missingKey: key };
        if (Array.isArray(value)) {
          details.type = 'array';
          details.arrayLength = value.length;
        } else if (value !== null && typeof value === 'object') {
          const allKeys = Object.keys(value);
          details.type = 'object';
          details.availableKeys = allKeys.slice(0, 20);
          if (allKeys.length > 20) details.totalKeys = allKeys.length;
        } else {
          details.type = value === null ? 'null' : typeof value;
        }
        requireThat(false, 'not_found', 'Result field is unavailable.', details);
      }
      value = value[key];
    }
    const result: any = { ref: input.ref, path: pointer, ...shape(value), offset, next: null, complete: true };
    const fits = (candidate: any) => bytes(candidate) + 64 <= maxBytes;
    if (typeof value === 'string') {
      requireThat(offset <= value.length && !splitSurrogate(value, offset), 'invalid', 'Text offset must lie on a Unicode character boundary.');
      let lo = offset, hi = Math.min(value.length, offset + maxBytes);
      while (lo < hi) { const end = Math.ceil((lo + hi) / 2); if (fits({ ...result, value: value.slice(offset, end), next: end, complete: false })) lo = end; else hi = end - 1; }
      if (splitSurrogate(value, lo)) lo--;
      requireThat(lo > offset || offset === value.length, 'limit', 'A character cannot fit this result page.');
      result.value = value.slice(offset, lo); result.complete = lo === value.length; result.next = result.complete ? null : lo;
    } else if (value !== null && typeof value === 'object') {
      const keys = Object.keys(value); requireThat(offset <= keys.length, 'invalid', 'Result offset is beyond the container.'); result.entries = [];
      for (const key of keys.slice(offset, offset + limit)) {
        const child = value[key], entry: any = { key, path: pointer + '/' + escaped(key), ...shape(child) };
        if (bytes(child) <= 512) entry.value = child;
        const trial = { ...result, entries: [...result.entries, entry], next: offset + result.entries.length + 1, complete: false };
        if (!fits(trial)) break;
        result.entries.push(entry);
      }
      result.complete = offset + result.entries.length === keys.length; result.next = result.complete ? null : offset + result.entries.length;
      requireThat(result.complete || result.entries.length > 0, 'limit', 'A result field cannot fit this page.');
    } else { requireThat(offset === 0, 'invalid', 'A scalar has no offset.'); result.value = value; }
    requireThat(fits(result), 'limit', 'Result page exceeds maxBytes.');
    return result;
  }
}

export async function formatKernelRunReply(result: any, results: Pick<ResultPages, 'retainResult'>, maxInlineChars = 6144) {
  if (!result || typeof result !== 'object' || !result.ok || !result.value?.cell) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: !result?.ok };
  }
  const cell = result.value.cell as Record<string, any>;
  const session = result.value.session as Record<string, any> | undefined;
  const outputs: any[] = Array.isArray(cell.outputs) ? cell.outputs : [];
  const { combined, plotCount } = retainedText(outputs, cell);
  let outputText = combined;
  let textTruncated = false;
  let retained: { ref: string; bytes: number } | null = null;
  let referenceState = 'unneeded';
  if (combined.length > maxInlineChars) {
    textTruncated = true;
    try {
      retained = await results.retainResult('kernel.run', result);
      referenceState = retained ? 'available' : 'capacity';
    } catch { referenceState = 'unavailable'; }
    const hint = retained ? 'Use rho_read with resultRef for the retained reply.'
      : 'No paged copy was saved (' + referenceState + ').';
    const marker = '\n… [Preview shortened. ' + hint + '] …\n';
    const space = Math.max(0, maxInlineChars - marker.length);
    const head = Math.floor(space / 4), tail = combined.length - (space - head);
    outputText = combined.slice(0, splitSurrogate(combined, head) ? head - 1 : head) + marker +
      combined.slice(splitSurrogate(combined, tail) ? tail + 1 : tail);
  }
  const value: Record<string, unknown> = {
    cellId: cell.cellId,
    outputRetention: outputRetention(cell, textTruncated, referenceState),
    state: cell.state,
    language: cell.language,
    ...(cell.notebook ? { notebook: cell.notebook } : {}),
    ...(cell.placeId ? { place: cell.placeId } : {}),
    ...(cell.problem ? { problem: cell.problem } : {}),
    ...(Array.isArray(cell.defined) && cell.defined.length ? { defined: cell.defined.slice(0, 32) } : {}),
    ...(Array.isArray(cell.files) && cell.files.length ? { files: cell.files.slice(0, 24).map((f: any) => ({ path: f.path, how: f.how })) } : {}),
    ...(plotCount > 0 ? { plotCount } : {}),
    ...(outputText ? { output: outputText } : {}),
    ...(textTruncated ? { textTruncated: true } : {}),
    ...(retained ? { resultRef: retained.ref, retainedBytes: retained.bytes } : {}),
    ...(session ? { session: { id: session.sessionId ?? session.id, state: session.state, language: session.language } } : {}),
  };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ apiVersion: result.apiVersion ?? '2.0', ok: true, value }) }],
    structuredContent: value,
    isError: false,
  };
}
