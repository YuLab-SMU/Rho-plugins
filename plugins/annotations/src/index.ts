import { fileMetadata } from '@rho-workspace/plugin-contracts';
import { readFileSync } from 'node:fs';
import { parseSkillFile } from '@rho-workspace/plugin-contracts';
import { skillPresentation, presentation, operationPresentation } from './presentation.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { canonical, digest, now, requireThat, stateDirectory, type DocumentSnapshotSource, type ResourceRef } from '@rho-workspace/plugin-contracts';
import { inputs, outputs, feedbackComposerPropsSchema } from './contract.js';
import { lineRangeOf, quoteOf, rowSignature, suggestEpistemicStance, type EpistemicStance } from './projection.js';
export * from './projection.js';
const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));
export const annotationLimits = {
  maxThreads: 128,
  maxMessages: 256,
  maxAnnotationBytes: 32 * 1024 * 1024,
  maxReceipts: 256,
  maxDecisions: 256,
  defaultClaimTtlMs: 300_000,
  maxClaimTtlMs: 900_000,
};
export interface AnnotationClaim {
  principal: string;
  label?: string;
  workspaceId?: string;
  sessionId?: string;
  claimedAt: string;
  expiresAt: string;
  ttlMs?: number;
}
export type AnnotationHandoffChannel = 'rho-conversation' | 'new-conversation' | 'external-agent' | 'copy-prompt';
const HANDOFF_CHANNELS: readonly AnnotationHandoffChannel[] = ['rho-conversation', 'new-conversation', 'external-agent', 'copy-prompt'];

export interface AnnotationHandoffTarget {
  channel?: AnnotationHandoffChannel;
  label?: string;
  principal?: string;
  conversationId?: string | null;
}

export interface OpenAnnotationSummary {
  annotationId: string;
  anchorSummary: string;
  preview: string;
  unread: boolean;
  handedOff: boolean;
  handoffEpoch?: number;
  handoffTarget?: AnnotationHandoffTarget;
  stance?: EpistemicStance;
  suggestedStance?: EpistemicStance;
  intent?: string;
  claim?: AnnotationClaim;
  expiredClaim?: AnnotationClaim;
  path?: string;
  anchorKind?: string;
  locus?: string;
  resource?: { id: string; version: string };
  figureRevision?: string;
  figureOccurrenceId?: string;
  version?: number;
  replyTo?: string;
  messageCount?: number;
  rowPreview?: string;
}

function handoffTargetOf(raw: any): AnnotationHandoffTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const channel = HANDOFF_CHANNELS.includes(raw.targetChannel) ? raw.targetChannel as AnnotationHandoffChannel : undefined;
  const label = typeof raw.targetLabel === 'string' && raw.targetLabel.trim() ? raw.targetLabel.trim() : undefined;
  const principal = typeof raw.targetPrincipal === 'string' && raw.targetPrincipal.trim() ? raw.targetPrincipal.trim() : undefined;
  const conversationId = raw.targetConversationId !== undefined ? (typeof raw.targetConversationId === 'string' ? raw.targetConversationId : null) : undefined;
  if (!channel && !label && !principal && conversationId === undefined) return undefined;
  return {
    ...(channel ? { channel } : {}),
    ...(label ? { label } : {}),
    ...(principal ? { principal } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
  };
}

function normalizeIntentInput(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  requireThat(trimmed.length > 0 && trimmed.length <= 120, 'invalid', 'Intent must be between 1 and 120 characters.');
  return trimmed;
}

function parseClaimObject(raw: any): AnnotationClaim | undefined {
  if (!raw || typeof raw !== 'object' || typeof raw.principal !== 'string' || typeof raw.expiresAt !== 'string') return undefined;
  return {
    principal: raw.principal,
    ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}),
    ...(typeof raw.workspaceId === 'string' && raw.workspaceId ? { workspaceId: raw.workspaceId } : {}),
    ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {}),
    claimedAt: typeof raw.claimedAt === 'string' ? raw.claimedAt : raw.expiresAt,
    expiresAt: raw.expiresAt,
    ...(typeof raw.ttlMs === 'number' ? { ttlMs: raw.ttlMs } : {}),
  };
}

function activeClaimOf(raw: any, nowMs = Date.now()): AnnotationClaim | undefined {
  const claim = parseClaimObject(raw);
  if (!claim) return undefined;
  const exp = Date.parse(claim.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return undefined;
  return claim;
}

function expiredClaimOf(thread: any, nowMs = Date.now()): AnnotationClaim | undefined {
  if (!thread || thread.status === 'resolved') return undefined;
  const claim = parseClaimObject(thread.claim);
  if (!claim) return undefined;
  const exp = Date.parse(claim.expiresAt);
  if (!Number.isFinite(exp) || exp > nowMs) return undefined;
  const claimedAtMs = Date.parse(claim.claimedAt);
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const repliedAfter = messages.some((m: any) => typeof m?.author === 'string' && m.author.startsWith('agent:') && Date.parse(String(m.at ?? '')) >= claimedAtMs);
  if (repliedAfter) return undefined;
  return claim;
}
function currentHandoffEpochOf(t: any): number {
  const fromHandoff = typeof t?.handoff?.epoch === 'number' ? t.handoff.epoch : (t?.handoff ? 1 : 0);
  const fromLast = typeof t?.lastHandoffEpoch === 'number' ? t.lastHandoffEpoch : 0;
  return Math.max(fromHandoff, fromLast);
}

export interface ColdAnnotationThread extends OpenAnnotationSummary {
  status: string;
  kind: string;
  messages: Array<{ id: string; author: string; at: string; text: string; replyTo?: string }>;
  rows?: Record<string, unknown>[];
}

function sanitizeAnchorRelativePath(input: string): { displayPath: string; publicPath: string } {
  const cleaned = input.replace(/\\/g, '/').replace(/[\u0000-\u001f\u007f|]+/g, '').trim().replace(/^(?:\.\/)+/, '');
  if (!cleaned) return { displayPath: '', publicPath: '' };
  const internalRunMatch = cleaned.match(/(?:^|\/)\.rho\/plugins\/runs\/[a-f0-9]+\/(?:artifacts\/)?(.+)$/i);
  if (internalRunMatch) {
    const base = path.posix.basename(internalRunMatch[1]!.replace(/\/+$/, ''));
    return { displayPath: base ? `run-artifact:${base}` : 'run-artifact', publicPath: '' };
  }
  const norm = path.posix.normalize(cleaned).replace(/^(?:\.\/)+/, '');
  const segments = norm.split('/').filter(Boolean);
  const touchesHiddenInternal = segments.some(seg => seg === '.rho' || seg === '..') || norm.startsWith('/');
  if (touchesHiddenInternal) {
    const base = path.posix.basename(norm);
    const safeBase = base && base !== '..' && base !== '.' && base !== '.rho' ? base : '';
    const touchesDotRho = segments.includes('.rho');
    return {
      displayPath: touchesDotRho ? (safeBase ? `artifact:${safeBase}` : 'artifact') : safeBase,
      publicPath: '',
    };
  }
  return { displayPath: norm, publicPath: norm };
}

function summarizeThreadAnchor(t: any): {
  path?: string;
  anchorKind?: string;
  locus?: string;
  anchorSummary: string;
  resource?: { id: string; version: string };
} {
  const a = t?.anchor ?? {};
  const rawPath = String(
    a.path ?? t?.source?.path ?? t?.source?.source?.path ?? t?.source?.metadata?.path ?? '',
  );
  const { displayPath, publicPath } = sanitizeAnchorRelativePath(rawPath);
  const anchorKind = typeof a.kind === 'string' && a.kind ? a.kind : undefined;
  let locus = '';
  let fallback = 'file';
  if (anchorKind === 'document') {
    fallback = 'doc';
    if (Array.isArray(a.lines) && a.lines.length >= 2) locus = `L${a.lines[0]}-${a.lines[1]}`;
  } else if (anchorKind === 'table') {
    fallback = 'table';
    if (a.columns?.length) locus = `col:${a.columns[0]}`;
    else if (a.entities?.length) locus = `rows:${a.entities.slice(0, 2).join(',')}`;
    else if (a.filter?.column) locus = `filter:${a.filter.column}`;
  } else if (anchorKind === 'figure') {
    fallback = 'plot';
    locus = a.entities?.values?.slice(0, 2).join(',') ?? 'marks';
  } else if (anchorKind === 'media') {
    fallback = 'image';
    locus = 'region';
  }
  const anchorSummary = `${displayPath || fallback}${locus ? ' ' + locus : ''}`.trim();
  const rawRes = a.resource ?? t?.source?.resource;
  const resource = rawRes && typeof rawRes.id === 'string' && typeof rawRes.version === 'string'
    ? { id: rawRes.id, version: rawRes.version }
    : undefined;
  return {
    ...(publicPath ? { path: publicPath } : {}),
    ...(anchorKind ? { anchorKind } : {}),
    ...(locus ? { locus } : {}),
    anchorSummary,
    ...(resource ? { resource } : {}),
  };
}

function formatCompactRowPreview(rows: unknown, maxChars = 180): string | undefined {
  if (!Array.isArray(rows) || !rows.length) return undefined;
  const first = rows[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return undefined;
  const parts: string[] = [];
  let len = 0;
  for (const [k, v] of Object.entries(first as Record<string, unknown>)) {
    if (v === undefined || v === null || v === '') continue;
    const vs = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 48) : String(v);
    const pair = `${k}=${vs}`;
    if (parts.length > 0 && len + pair.length + 2 > maxChars) break;
    parts.push(pair);
    len += pair.length + 2;
  }
  return parts.length ? parts.join(', ') : undefined;
}

// Cold, zero-wakeup, zero-mutation summary of open annotations for Work Graph digests and reads.
// Never creates directories or records read receipts.
function isHumanAuthoredThread(thread: any): boolean {
  const firstAuthor = String(thread?.messages?.[0]?.author ?? '');
  return Boolean(firstAuthor && !firstAuthor.startsWith('agent:'));
}

export async function readOpenAnnotationSummaries(projectRoot: string, metadata = fileMetadata): Promise<OpenAnnotationSummary[]> {
  try {
    const resolved = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
    const list = await metadata.readJson<any[]>(path.join(resolved, '.rho', 'plugins', 'annotations', 'state.json'), []);
    if (!Array.isArray(list)) return [];
    const out: OpenAnnotationSummary[] = [];
    for (const t of list) {
      if (!t || t.status === 'resolved') continue;
      const latest = t.messages?.[t.messages.length - 1];
      const preview = String(latest?.draft?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!preview) continue;
      const reads = Array.isArray(t.reads) ? t.reads : [];
      const hasAgentRead = reads.some((r: any) => typeof r?.principal === 'string' && r.principal.startsWith('agent:') && r.versionRead >= (t.version ?? 1));
      const hasAgentReply = (t.messages ?? []).some((m: any) => typeof m?.author === 'string' && m.author.startsWith('agent:'));
      const meta = summarizeThreadAnchor(t);
      const rowPreview = formatCompactRowPreview(t.source?.rows);
      const handoffEpoch = t.handoff ? Math.max(1, currentHandoffEpochOf(t)) : undefined;
      const handoffTarget = handoffTargetOf(t.handoff);
      const claim = activeClaimOf(t.claim);
      const expiredClaim = claim ? undefined : expiredClaimOf(t);
      const explicitStance: EpistemicStance | undefined = ['revise', 'audit', 'protect', 'compare'].includes(t.stance) ? t.stance : undefined;
      const suggestedStance = explicitStance ? undefined : suggestEpistemicStance(preview)?.stance;
      const intent = typeof t.intent === 'string' && t.intent.trim() ? t.intent.trim() : undefined;
      out.push({
        annotationId: String(t.annotationId),
        anchorSummary: meta.anchorSummary,
        preview,
        unread: !hasAgentRead && !hasAgentReply && !(latest?.author ?? '').startsWith('agent:'),
        handedOff: !!t.handoff,
        ...(handoffEpoch !== undefined ? { handoffEpoch } : {}),
        ...(handoffTarget ? { handoffTarget } : {}),
        ...(explicitStance ? { stance: explicitStance } : {}),
        ...(suggestedStance ? { suggestedStance } : {}),
        ...(intent ? { intent } : {}),
        ...(claim ? { claim } : {}),
        ...(expiredClaim ? { expiredClaim } : {}),
        ...(meta.path ? { path: meta.path } : {}),
        ...(meta.anchorKind ? { anchorKind: meta.anchorKind } : {}),
        ...(meta.locus ? { locus: meta.locus } : {}),
        ...(meta.resource ? { resource: meta.resource } : {}),
        ...(t.anchor?.kind === 'figure' && typeof t.anchor.figure?.revision === 'string' ? { figureRevision: t.anchor.figure.revision } : {}),
        ...(t.anchor?.kind === 'figure' && typeof t.anchor.figure?.occurrenceId === 'string' ? { figureOccurrenceId: t.anchor.figure.occurrenceId } : {}),
        ...(typeof t.version === 'number' ? { version: t.version } : {}),
        ...(typeof latest?.id === 'string' ? { replyTo: latest.id } : {}),
        messageCount: Array.isArray(t.messages) ? t.messages.length : 0,
        ...(rowPreview ? { rowPreview } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

// Cold, zero-wakeup, zero-mutation detail view of a single annotation thread for Work Graph drill-down.
export async function readAnnotationThreadCold(projectRoot: string, annotationId: string, metadata = fileMetadata): Promise<ColdAnnotationThread | null> {
  try {
    const resolved = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
    const list = await metadata.readJson<any[]>(path.join(resolved, '.rho', 'plugins', 'annotations', 'state.json'), []);
    if (!Array.isArray(list)) return null;
    const t = list.find(item => item && String(item.annotationId) === annotationId);
    if (!t) return null;
    const rawMessages = Array.isArray(t.messages) ? t.messages : [];
    const latest = rawMessages[rawMessages.length - 1];
    const preview = String(latest?.draft?.text ?? '').replace(/\s+/g, ' ').trim();
    const reads = Array.isArray(t.reads) ? t.reads : [];
    const hasAgentRead = reads.some((r: any) => typeof r?.principal === 'string' && r.principal.startsWith('agent:') && r.versionRead >= (t.version ?? 1));
    const hasAgentReply = rawMessages.some((m: any) => typeof m?.author === 'string' && m.author.startsWith('agent:'));
    const meta = summarizeThreadAnchor(t);
    const messages = rawMessages.slice(-16).map((m: any) => ({
      id: String(m.id ?? ''),
      author: String(m.author ?? ''),
      at: String(m.at ?? ''),
      text: String(m.draft?.text ?? '').slice(0, 4096),
      ...(typeof m.replyTo === 'string' ? { replyTo: m.replyTo } : {}),
    }));
    const rows = Array.isArray(t.source?.rows) ? t.source.rows.slice(0, 12) : undefined;
    const explicitStance: EpistemicStance | undefined = ['revise', 'audit', 'protect', 'compare'].includes(t.stance) ? t.stance : undefined;
    const suggestedStance = explicitStance ? undefined : suggestEpistemicStance(preview)?.stance;
    const intent = typeof t.intent === 'string' && t.intent.trim() ? t.intent.trim() : undefined;
    const handoffTarget = handoffTargetOf(t.handoff);
    return {
      annotationId: String(t.annotationId),
      anchorSummary: meta.anchorSummary,
      preview,
      unread: !hasAgentRead && !hasAgentReply && !(latest?.author ?? '').startsWith('agent:'),
      handedOff: !!t.handoff,
      ...(handoffTarget ? { handoffTarget } : {}),
      ...(explicitStance ? { stance: explicitStance } : {}),
      ...(suggestedStance ? { suggestedStance } : {}),
      ...(intent ? { intent } : {}),
      status: String(t.status ?? 'open'),
      kind: String(t.kind ?? 'note'),
      ...(meta.path ? { path: meta.path } : {}),
      ...(meta.anchorKind ? { anchorKind: meta.anchorKind } : {}),
      ...(meta.locus ? { locus: meta.locus } : {}),
      ...(meta.resource ? { resource: meta.resource } : {}),
      ...(typeof t.version === 'number' ? { version: t.version } : {}),
      ...(typeof latest?.id === 'string' ? { replyTo: latest.id } : {}),
      messageCount: rawMessages.length,
      messages,
      ...(rows?.length ? { rows } : {}),
    };
  } catch {
    return null;
  }
}
export interface AnnotationSources {
  documents?: DocumentSnapshotSource & { anchor(id: string, version: number, from: number, to: number): Promise<any>; read(id: string): Promise<{ version: number; content?: string; path?: string }> };
  tables?: { anchor(ref: ResourceRef, entities: string[]): Promise<any>; rows?: (ref: ResourceRef) => Promise<{ resource: any; rows: Record<string, any>[]; columns: Array<{ name: string; type: string }>; entityKey: string | null; namespace: string | null }> };
  files?: { resolve(ref: ResourceRef): Promise<unknown> };
}
export class Annotations {
  limits: typeof annotationLimits;
  constructor(public root: string, public sources: AnnotationSources, limits: Partial<typeof annotationLimits> = {}, private metadata = fileMetadata) { this.limits = { ...annotationLimits, ...limits }; }
  private async file() { return path.join(await stateDirectory(this.root, '.rho/plugins/annotations'), 'state.json'); }
  async state(): Promise<any[]> { return this.metadata.readJson<any[]>(await this.file(), []); }
  async list() { return Promise.all((await this.state()).map(thread => this.read(thread.annotationId))); }
  async read(annotationId: string, reader?: string) {
    const all = await this.state();
    let thread = all.find(t => t.annotationId === annotationId);
    requireThat(thread, 'not_found', 'Annotation thread is missing.');
    // Record automatic Agent read receipts without mutating thread.version or receipts history.
    if (reader && reader.startsWith('agent:')) {
      const reads: Array<{ principal: string; at: string; versionRead: number }> = Array.isArray(thread.reads) ? [...thread.reads] : [];
      const existing = reads.find(r => r.principal === reader);
      if (!existing || existing.versionRead < thread.version) {
        const nextReads = [...reads.filter(r => r.principal !== reader), { principal: reader, at: now(), versionRead: thread.version }].slice(-128);
        thread = { ...thread, reads: nextReads };
        const nextAll = all.map(t => t.annotationId === annotationId ? thread : t);
        await this.metadata.atomicJson(await this.file(), nextAll);
      }
    }
    let sourceStatus: any = { state: 'snapshot-retained' };
    try {
      if (thread.anchor.kind === 'document') {
        requireThat(this.sources.documents, 'unavailable', 'Document owner is absent.');
        const current = await this.sources.documents.read(thread.anchor.documentId);
        sourceStatus = { state: current.version === thread.anchor.version ? 'same-version' : 'version-differs', currentVersion: current.version, anchoredVersion: thread.anchor.version };
      } else if (thread.anchor.kind === 'resource' || thread.anchor.kind === 'media') {
        requireThat(this.sources.files, 'unavailable', 'Files owner is absent.');
        await this.sources.files.resolve(thread.anchor.resource);
        sourceStatus = { state: 'same-version' };
      } else if (thread.anchor.kind === 'figure') {
        sourceStatus = { state: 'snapshot-retained' };
      } else {
        requireThat(this.sources.tables, 'unavailable', 'Table owner is absent.');
        if (Array.isArray(thread.anchor.entities) && thread.anchor.entities.length > 0 && !thread.anchor.target) {
          await this.sources.tables.anchor(thread.anchor.resource, thread.anchor.entities);
        } else if (this.sources.tables.rows) {
          await this.sources.tables.rows(thread.anchor.resource);
        } else if (this.sources.files) {
          await this.sources.files.resolve(thread.anchor.resource);
        }
        sourceStatus = { state: 'same-version' };
      }
    } catch { sourceStatus = { state: 'source-unavailable', snapshot: 'retained' }; }
    const liveClaim = activeClaimOf(thread.claim);
    const expiredClaim = liveClaim ? undefined : expiredClaimOf(thread);
    return {
      ...thread,
      ...(thread.claim !== undefined ? { claim: liveClaim ?? null } : {}),
      ...(expiredClaim ? { expiredClaim } : {}),
      sourceStatus,
    };
  }
  async create(b: any, author: string) { return this.submit(b, author, false); }
  async reply(b: any, author: string) { return this.submit(b, author, true); }
  // Validate the entire batch against a private snapshot, including sequential
  // replies on one thread. Actual submissions still enforce their conditions.
  async prepareReplies(items: any[], author: string) {
    const preview = await this.state();
    const prepared = [];
    for (const item of items) {
      const thread = preview.find(t => t.annotationId === item.annotationId);
      const old = thread?.receipts.find((r: any) => r.changeId === item.changeId);
      const input = item.expectedVersion !== undefined ? item : {
        ...item, expectedVersion: old ? old.version - 1 : thread?.version ?? 0, requireHandoffEpoch: true,
      };
      await this.submit(input, author, true, preview);
      prepared.push(input);
    }
    return prepared;
  }
  async update(b: any, author: string, localOwner = false) {
    requireThat(/^[A-Za-z0-9._:@-]{1,128}$/.test(b.annotationId) && /^[A-Za-z0-9._:@-]{1,128}$/.test(b.changeId) && Number.isSafeInteger(b.expectedVersion) && b.expectedVersion > 0, 'invalid', 'Invalid update identity or version.');
    const all = await this.state(), current = all.find(t => t.annotationId === b.annotationId);
    requireThat(current, 'not_found', 'Annotation thread is missing.');
    const requestDigest = digest(canonical({ b, author, update: true }));
    const old = current.receipts.find((r: any) => r.changeId === b.changeId);
    if (old) { requireThat(old.requestDigest === requestDigest, 'conflict', 'Update changeId names different content or author.'); return { ...current, receipt: old }; }
    requireThat(current.version === b.expectedVersion, 'stale', 'Annotation advanced; read the current thread before updating.', { actualVersion: current.version });
    requireThat(b.status !== undefined || b.stance !== undefined || b.intent !== undefined || b.pinned !== undefined || b.handoff !== undefined || b.claim !== undefined || b.editMessage !== undefined, 'invalid', 'Specify status, stance, intent, pinned, handoff, claim or editMessage to update.');
    if (b.status === 'resolved' && author.startsWith('agent:') && !localOwner && isHumanAuthoredThread(current)) {
      requireThat(false, 'unauthorized', 'Only a person can mark a person’s review note resolved. Submit your revision via annotation.reply (omit resolve) so the thread stays open for human verification.');
    }
    const nextIntent = normalizeIntentInput(b.intent);
    const version = current.version + 1, at = now();
    let messages = current.messages;
    if (b.editMessage) {
      const trimmed = typeof b.editMessage.text === 'string' ? b.editMessage.text.trim() : '';
      requireThat(trimmed.length > 0 && Buffer.byteLength(b.editMessage.text) <= 32768, 'invalid', 'Updated message must be non-empty and within 32 KiB.');
      const idx = messages.findIndex((m: any) => m.id === b.editMessage.messageId);
      requireThat(idx >= 0, 'not_found', 'Target message is missing.');
      const sameLocalPerson = localOwner && (messages[idx].author === 'browser:local' || messages[idx].author === 'operator');
      requireThat(messages[idx].author === author || sameLocalPerson, 'unauthorized', 'Only the original author may edit a message.');
      messages = messages.map((m: any, i: number) => i !== idx ? m : {
        ...m,
        editedAt: at,
        draft: { source: { kind: 'inline' }, sha256: digest(b.editMessage.text), text: b.editMessage.text },
      });
    }
    const baseEpoch = currentHandoffEpochOf(current);
    const reopeningHandedOff = b.status === 'open' && current.status === 'resolved' && Boolean(current.handoff);
    let nextHandoff: any;
    let nextLastEpoch: number | undefined = typeof current.lastHandoffEpoch === 'number' ? current.lastHandoffEpoch : undefined;
    let handoffEpochAdvanced = false;
    if (b.handoff === undefined) {
      if (reopeningHandedOff) {
        const nextEpoch = baseEpoch + 1;
        nextHandoff = { ...current.handoff, requestedAt: at, requestedBy: author, epoch: nextEpoch };
        nextLastEpoch = nextEpoch;
        handoffEpochAdvanced = true;
      } else {
        nextHandoff = current.handoff;
      }
    } else if (b.handoff === null) {
      nextHandoff = null;
      if (baseEpoch > 0) nextLastEpoch = baseEpoch;
    } else {
      const nextEpoch = baseEpoch + 1;
      if (b.handoff.targetChannel !== undefined) {
        requireThat(HANDOFF_CHANNELS.includes(b.handoff.targetChannel), 'invalid', 'Invalid handoff targetChannel.');
      }
      const targetLabel = typeof b.handoff.targetLabel === 'string' && b.handoff.targetLabel.trim()
        ? b.handoff.targetLabel.trim().slice(0, 128) : undefined;
      const targetPrincipal = typeof b.handoff.targetPrincipal === 'string' && b.handoff.targetPrincipal.trim()
        ? b.handoff.targetPrincipal.trim().slice(0, 128) : undefined;
      nextHandoff = {
        requestedAt: at,
        requestedBy: author,
        epoch: nextEpoch,
        ...(b.handoff.targetConversationId !== undefined ? { targetConversationId: b.handoff.targetConversationId } : {}),
        ...(b.handoff.targetChannel !== undefined ? { targetChannel: b.handoff.targetChannel } : {}),
        ...(targetLabel ? { targetLabel } : {}),
        ...(targetPrincipal ? { targetPrincipal } : {}),
      };
      nextLastEpoch = nextEpoch;
      handoffEpochAdvanced = true;
    }
    // Advisory TTL claim lease: expires automatically and never blocks human edits, resolve, reassign or delete.
    let nextClaim: any = current.claim;
    if (b.claim === null) {
      nextClaim = null;
    } else if (b.claim && typeof b.claim === 'object') {
      const rawTtl = typeof b.claim.ttlMs === 'number' && Number.isFinite(b.claim.ttlMs) ? Math.trunc(b.claim.ttlMs) : this.limits.defaultClaimTtlMs;
      const ttlMs = Math.min(this.limits.maxClaimTtlMs, Math.max(1000, rawTtl));
      const expiresAt = new Date(Date.parse(at) + ttlMs).toISOString();
      const label = typeof b.claim.label === 'string' && b.claim.label.trim() ? b.claim.label.trim().slice(0, 128) : undefined;
      const workspaceId = typeof b.claim.workspaceId === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(b.claim.workspaceId) ? b.claim.workspaceId : undefined;
      const sessionId = typeof b.claim.sessionId === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(b.claim.sessionId) ? b.claim.sessionId : undefined;
      nextClaim = { principal: author, ...(label ? { label } : {}), ...(workspaceId ? { workspaceId } : {}), ...(sessionId ? { sessionId } : {}), claimedAt: at, expiresAt, ttlMs };
    } else if (handoffEpochAdvanced || b.status === 'resolved' || b.handoff === null) {
      if (nextClaim !== undefined) nextClaim = null;
    }
    const receipt = { changeId: b.changeId, requestDigest, version, author, at };
    const receipts = [...current.receipts, receipt].slice(-this.limits.maxReceipts);
    const next: any = {
      ...current,
      version,
      messages,
      ...(b.status !== undefined ? { status: b.status } : {}),
      ...(b.stance !== undefined && b.stance !== null ? { stance: b.stance } : {}),
      ...(nextIntent !== undefined && nextIntent !== null ? { intent: nextIntent } : {}),
      ...(b.pinned !== undefined ? { pinned: !!b.pinned } : {}),
      ...(nextHandoff !== undefined ? { handoff: nextHandoff } : {}),
      ...(nextLastEpoch !== undefined ? { lastHandoffEpoch: nextLastEpoch } : {}),
      ...(nextClaim !== undefined ? { claim: nextClaim } : {}),
      receipts,
      receipt,
      retainedFromVersion: receipts[0].version,
    };
    if (b.stance === null) delete next.stance;
    if (nextIntent === null) delete next.intent;
    const state = all.map(t => t === current ? next : t);
    requireThat(Buffer.byteLength(JSON.stringify(state)) <= this.limits.maxAnnotationBytes, 'limit', 'Annotation metadata budget reached.');
    await this.metadata.atomicJson(await this.file(), state);
    return next;
  }
  async delete(b: any, author: string, human = false) {
    requireThat(/^[A-Za-z0-9._:@-]{1,128}$/.test(b.annotationId) && /^[A-Za-z0-9._:@-]{1,128}$/.test(b.changeId), 'invalid', 'Invalid delete identity.');
    requireThat(b.expectedVersion === undefined || (Number.isSafeInteger(b.expectedVersion) && b.expectedVersion > 0), 'invalid', 'Invalid expectedVersion.');
    const all = await this.state(), current = all.find(t => t.annotationId === b.annotationId);
    if (!current) return { annotationId: b.annotationId, deleted: false };
    const soleAuthor = Array.isArray(current.messages) && current.messages.every((m: any) => m.author === author) && !(current.decisions?.length);
    requireThat(human || soleAuthor, 'unauthorized', 'Only a person in the browser or the sole author of an un-replied note may delete it.');
    if (b.expectedVersion !== undefined) {
      requireThat(current.version === b.expectedVersion, 'stale', 'Annotation advanced; read the current thread before deleting.', { actualVersion: current.version });
    }
    const next = all.filter(t => t.annotationId !== b.annotationId);
    await this.metadata.atomicJson(await this.file(), next);
    return { annotationId: b.annotationId, deleted: true };
  }
  async decide(b: any, author: string, human = false) {
    requireThat(/^[A-Za-z0-9._:@-]{1,128}$/.test(b.changeId) && Number.isSafeInteger(b.expectedVersion) && b.expectedVersion > 0, 'invalid', 'Invalid decision identity or version.');
    requireThat(human, 'unauthorized', 'Only an authenticated browser person records a review decision.');
    const all = await this.state(), current = all.find(t => t.annotationId === b.annotationId);
    requireThat(current, 'not_found', 'Review thread is missing.');
    const requestDigest = digest(canonical({ b, author, decision: true }));
    const old = current.receipts.find((r: any) => r.changeId === b.changeId);
    if (old) { requireThat(old.requestDigest === requestDigest, 'conflict', 'This decision identity names different content.'); return { ...current, receipt: old }; }
    requireThat(current.version === b.expectedVersion, 'stale', 'Review advanced; read the current thread before deciding.');
    const target = current.messages.find((m: any) => m.id === b.targetMessageId);
    requireThat(target?.replyTo && target.author.startsWith('agent:'), 'condition', 'Decide on an explicit Agent reply.');
    requireThat(Array.isArray(b.resources) && b.resources.length > 0 && b.resources.length <= 16 && b.resources.every((r: any) => target.resources?.some((t: any) => t.id === r.id && t.version === r.version)), 'condition', 'Choose exact results linked by this reply.');
    const ordered = (refs: any[]) => [...refs].sort((a,b) => (a.id + a.version).localeCompare(b.id + b.version));
    const decisions = current.decisions ?? [], sameTarget = (d: any) => d.targetMessageId === b.targetMessageId && canonical(ordered(d.resources)) === canonical(ordered(b.resources));
    const previous = decisions.filter(sameTarget).at(-1);
    requireThat(!previous || b.supersedes === previous.id && previous.author === author, 'stale', 'Name your latest decision when correcting it.');
    requireThat(!b.supersedes || previous?.id === b.supersedes, 'condition', 'The decision being corrected does not match these result versions.');
    requireThat(['accepted', 'needs-changes', 'withdrawn'].includes(b.status) && (b.status !== 'withdrawn' || previous), 'invalid', 'Choose a review decision; withdrawal needs a previous decision.');
    const draft = b.draft ? await this.sources.documents!.snapshot(b.draft.documentId, b.draft.version) : null;
    requireThat(b.status !== 'needs-changes' || draft?.code.trim(), 'invalid', 'Explain what needs to change.');
    requireThat(decisions.length < this.limits.maxDecisions, 'limit', 'Review decision budget reached; earlier decisions are retained.', { limit: 'maxDecisions' });
    const version = current.version + 1, at = now();
    const record = { id: digest(canonical([b.annotationId, requestDigest])), version, author, at, targetMessageId: b.targetMessageId, resources: b.resources, status: b.status, reason: draft?.code ?? '', ...(draft ? { draft: { source: draft.source, sha256: draft.sha256 } } : {}), ...(b.supersedes ? { supersedes: b.supersedes } : {}) };
    const receipt = { changeId: b.changeId, requestDigest, version, author, at };
    const receipts = [...current.receipts, receipt].slice(-this.limits.maxReceipts);
    const next = { ...current, version, decisions: [...decisions, record], receipts, receipt, retainedFromVersion: receipts[0].version };
    const state = all.map(t => t === current ? next : t);
    requireThat(Buffer.byteLength(JSON.stringify(state)) <= this.limits.maxAnnotationBytes, 'limit', 'Annotation metadata budget reached.');
    await this.metadata.atomicJson(await this.file(), state); return next;
  }
  private async submit(b: any, author: string, reply: boolean, preview?: any[]) {
    requireThat(/^[A-Za-z0-9._:@-]{1,128}$/.test(b.annotationId) && /^[A-Za-z0-9._:@-]{1,128}$/.test(b.changeId) && Number.isSafeInteger(b.expectedVersion), 'invalid', 'Invalid annotation identity or conditional version.');
    if (reply && b.resolve !== undefined) {
      requireThat(typeof b.resolve === 'boolean', 'invalid', 'resolve must be a boolean.');
    }
    const submittedIntent = b.intent === undefined ? undefined : normalizeIntentInput(b.intent);
    requireThat(submittedIntent !== null, 'invalid', 'Intent on create or reply must be a non-empty string.');
    const all = preview ?? await this.state(), current = all.find(t => t.annotationId === b.annotationId);
    const deferResolveToReviewer = Boolean(reply && b.resolve === true && author.startsWith('agent:') && isHumanAuthoredThread(current));
    const requestDigest = digest(canonical({ b, author, reply }));
    const old = current?.receipts.find((r: any) => r.changeId === b.changeId);
    if (old) {
      requireThat(old.requestDigest === requestDigest, 'conflict', 'Annotation changeId names different content or author.');
      return deferResolveToReviewer ? { ...current, receipt: old, resolutionDeferredToReviewer: true } : { ...current, receipt: old };
    }
    const currentEpoch = currentHandoffEpochOf(current);
    if (reply && b.handoffEpoch !== undefined) {
      requireThat(Number.isSafeInteger(b.handoffEpoch) && b.handoffEpoch > 0, 'invalid', 'handoffEpoch must be a positive integer.');
      if (currentEpoch !== b.handoffEpoch) {
        requireThat(false, 'stale', 'Handoff epoch advanced; read the current note before replying.', {
          reason: 'stale_handoff_epoch',
          actualVersion: current?.version ?? 0,
          currentHandoffEpoch: currentEpoch,
          latestText: current?.messages?.at(-1)?.draft?.text ?? '',
        });
      }
    } else if (reply && currentEpoch > 0 && (b.requireHandoffEpoch === true || (author.startsWith('agent:') && currentEpoch > 1))) {
      requireThat(false, 'stale', 'This handed-off note requires the current handoffEpoch; read the current note before replying.', {
        reason: 'stale_handoff_epoch',
        actualVersion: current?.version ?? 0,
        currentHandoffEpoch: currentEpoch,
        latestText: current?.messages?.at(-1)?.draft?.text ?? '',
      });
    }
    requireThat((current?.version ?? 0) === b.expectedVersion, 'stale', 'Annotation version changed; reconcile missing receipts without replay.', { actualVersion: current?.version ?? 0, ...(currentHandoffEpochOf(current) > 0 ? { currentHandoffEpoch: currentHandoffEpochOf(current) } : {}) });
    const resolvedReplyTo = reply ? (typeof b.replyTo === 'string' && b.replyTo.length > 0 ? b.replyTo : current?.messages?.at(-1)?.id) : undefined;
    requireThat(reply ? Boolean(current && resolvedReplyTo && current.messages.some((m: any) => m.id === resolvedReplyTo)) : !current && b.expectedVersion === 0, 'condition', 'Creation requires a new thread; replies require an explicit existing message.');
    requireThat(current || all.length < this.limits.maxThreads, 'limit', 'Annotation thread budget reached; submitted content is retained.', { limit: 'maxThreads', maximum: this.limits.maxThreads });
    requireThat(all.reduce((n, t) => n + t.messages.length, 0) < this.limits.maxMessages, 'limit', 'Annotation message budget reached; submitted content is retained.', { limit: 'maxMessages', maximum: this.limits.maxMessages });
    const documents = this.sources.documents;
    let draftPayload: { source: any; sha256: string; text: string };
    if (b.draft) {
      requireThat(documents, 'unavailable', 'A versioned Documents draft is required.');
      const draft = await documents.snapshot(b.draft.documentId, b.draft.version);
      requireThat(draft.code.trim().length, 'invalid', 'Submitted draft must not be empty.');
      draftPayload = { source: draft.source, sha256: draft.sha256, text: draft.code };
    } else {
      requireThat(typeof b.text === 'string' && b.text.trim().length > 0 && Buffer.byteLength(b.text) <= 32768, 'invalid', 'Submitted note text must not be empty and must stay within 32 KiB.');
      draftPayload = { source: { kind: 'inline' }, sha256: digest(b.text), text: b.text };
    }
    let source = current?.source;
    let storedAnchor = current?.anchor ?? b.anchor;
    if (!reply) {
      requireThat(b.anchor && ['document', 'table', 'figure', 'media', 'resource'].includes(b.anchor.kind), 'invalid', 'Select a document, table, figure, media or resource anchor.');
      if (b.anchor.kind === 'document') {
        requireThat(documents, 'unavailable', 'Document owner is required for document anchors.');
        const anchored = await documents.anchor(b.anchor.documentId, b.anchor.version, b.anchor.from, b.anchor.to);
        let lines = b.anchor.lines;
        let quote = b.anchor.quote;
        try {
          const snap = await documents.snapshot(b.anchor.documentId, b.anchor.version);
          if (!lines) lines = lineRangeOf(snap.code, b.anchor.from, b.anchor.to);
          if (!quote) quote = { ...quoteOf(snap.code, b.anchor.from, b.anchor.to), sha256: anchored.sha256 };
        } catch { /* retain exact anchored snippet even if full snapshot unavailable */ }
        source = { ...anchored, ...(lines ? { lines } : {}), ...(quote ? { quote } : {}) };
        storedAnchor = {
          ...b.anchor,
          ...(anchored.source?.path && !b.anchor.path ? { path: anchored.source.path } : {}),
          ...(lines ? { lines } : {}),
          ...(quote ? { quote } : {}),
        };
      } else if (b.anchor.kind === 'resource') {
        requireThat(this.sources.files, 'unavailable', 'Files owner is required.');
        const { storage, ...metadata } = await this.sources.files.resolve(b.anchor.resource) as any;
        source = { kind: 'resource', resource: b.anchor.resource, metadata };
        storedAnchor = { ...b.anchor, ...(metadata?.path && !b.anchor.path ? { path: metadata.path } : {}) };
      } else if (b.anchor.kind === 'media') {
        requireThat(this.sources.files, 'unavailable', 'Files owner is required for media anchors.');
        const { storage, ...metadata } = await this.sources.files.resolve(b.anchor.resource) as any;
        source = { kind: 'media', resource: b.anchor.resource, region: b.anchor.region, metadata };
        storedAnchor = { ...b.anchor, ...(metadata?.path && !b.anchor.path ? { path: metadata.path } : {}) };
      } else if (b.anchor.kind === 'figure') {
        requireThat(b.anchor.figure && (b.anchor.figure.revision || b.anchor.figure.sha256 || b.anchor.figure.cellId || b.anchor.figure.path), 'invalid', 'Figure anchor must name a revision, cellId, file path or sha256.');
        source = { kind: 'figure', figure: b.anchor.figure, ...(b.anchor.layer !== undefined ? { layer: b.anchor.layer } : {}), ...(b.anchor.entities ? { entities: b.anchor.entities } : {}), ...(b.anchor.bbox ? { bbox: b.anchor.bbox } : {}) };
      } else {
        requireThat(this.sources.tables, 'unavailable', 'Table anchor owner is unavailable.');
        const hasEntities = Array.isArray(b.anchor.entities) && b.anchor.entities.length > 0;
        const hasRowSnaps = Array.isArray(b.anchor.rowSnapshots) && b.anchor.rowSnapshots.length > 0;
        const hasColumns = Array.isArray(b.anchor.columns) && b.anchor.columns.length > 0;
        const hasFilter = !!b.anchor.filter;
        requireThat(hasEntities || hasRowSnaps || hasColumns || hasFilter, 'invalid', 'Table anchor must specify entities, rowSnapshots, columns or filter.');
        if (hasEntities && !b.anchor.target && !hasColumns && !hasFilter && !hasRowSnaps) {
          const anchored = await this.sources.tables.anchor(b.anchor.resource, b.anchor.entities);
          const resolvedPath = b.anchor.path ?? anchored?.path;
          source = resolvedPath && !anchored?.path ? { ...anchored, path: resolvedPath } : anchored;
          storedAnchor = resolvedPath && !b.anchor.path ? { ...b.anchor, path: resolvedPath } : b.anchor;
        } else {
          requireThat(this.sources.tables.rows, 'unavailable', 'Table row reader is unavailable for extended table anchors.');
          const data = await this.sources.tables.rows!(b.anchor.resource);
          const colNames = new Set(data.columns.map(c => c.name));
          if (hasColumns) requireThat(b.anchor.columns.every((c: string) => colNames.has(c)), 'invalid', 'Anchored columns must exist in this table version.');
          if (hasFilter) requireThat(colNames.has(b.anchor.filter.column), 'invalid', 'Filter column must exist in this table version.');
          let rows: Record<string, any>[] = [];
          let enrichedSnapshots = b.anchor.rowSnapshots;
          if (hasEntities) {
            requireThat(data.entityKey, 'invalid', 'Entity table anchors require a declared entity key.');
            const wanted = new Set(b.anchor.entities);
            rows = data.rows.filter(r => wanted.has(String(r[data.entityKey!])));
            requireThat(rows.length === wanted.size, 'invalid', 'Choose unique stable entity keys present in the exact table version.');
          } else if (hasRowSnaps) {
            const allCols = data.columns.map(c => c.name);
            enrichedSnapshots = b.anchor.rowSnapshots.map((snap: any) => {
              const row = Number.isInteger(snap.index) && snap.index >= 0 && snap.index < data.rows.length ? data.rows[snap.index] : undefined;
              if (row) {
                rows.push(row);
                return { ...snap, signature: snap.signature || rowSignature(row, allCols), values: snap.values ?? row };
              }
              return snap;
            });
          }
          const resolvedPath = b.anchor.path ?? data.resource?.path;
          source = {
            kind: 'table',
            resource: b.anchor.resource,
            ...(resolvedPath ? { path: resolvedPath } : {}),
            ...(b.anchor.target ? { target: b.anchor.target } : {}),
            ...(data.namespace ? { namespace: data.namespace } : {}),
            ...(data.entityKey ? { entityKey: data.entityKey } : {}),
            ...(hasColumns ? { columns: b.anchor.columns } : {}),
            ...(hasFilter ? { filter: b.anchor.filter } : {}),
            ...(rows.length ? { rows } : {}),
          };
          storedAnchor = {
            ...b.anchor,
            ...(resolvedPath ? { path: resolvedPath } : {}),
            ...(enrichedSnapshots ? { rowSnapshots: enrichedSnapshots } : {}),
          };
        }
      }
    }
    // These are explicit references supplied by the author, not inferred
    // from a later run or matching filename. Resolution checks project containment.
    if (b.resources?.length) {
      requireThat(this.sources.files, 'unavailable', 'Linked resources require their Files owner.');
      for (const resource of b.resources) await this.sources.files!.resolve(resource);
    }
    const version = (current?.version ?? 0) + 1;
    const receipt = { changeId: b.changeId, requestDigest, version, author, at: now() };
    const replyWorkspaceId = reply && typeof b.workspaceId === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(b.workspaceId)
      ? b.workspaceId
      : (reply && current?.claim?.principal === author && typeof current?.claim?.workspaceId === 'string' ? current.claim.workspaceId : undefined);
    const replySessionId = reply && typeof b.sessionId === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(b.sessionId)
      ? b.sessionId
      : (reply && current?.claim?.principal === author && typeof current?.claim?.sessionId === 'string' ? current.claim.sessionId : undefined);
    const message = {
      id: digest(canonical([b.annotationId, version, requestDigest])),
      author,
      at: receipt.at,
      draft: draftPayload,
      ...(reply ? { replyTo: resolvedReplyTo } : {}),
      ...(b.resources ? { resources: b.resources.map((r: ResourceRef) => ({ id: r.id, version: r.version })) } : {}),
      ...(replyWorkspaceId ? { workspaceId: replyWorkspaceId } : {}),
      ...(replySessionId ? { sessionId: replySessionId } : {}),
    };
    const receipts = [...(current?.receipts ?? []), receipt].slice(-this.limits.maxReceipts);
    const result: any = {
      annotationId: b.annotationId,
      version,
      anchor: storedAnchor,
      source,
      messages: [...(current?.messages ?? []), message],
      ...(current?.decisions ? { decisions: current.decisions } : {}),
      kind: current?.kind ?? b.kind ?? (author.startsWith('agent:') ? 'explanation' : 'note'),
      ...(current?.stance !== undefined ? { stance: current.stance } : b.stance !== undefined ? { stance: b.stance } : {}),
      ...(submittedIntent !== undefined ? { intent: submittedIntent } : current?.intent !== undefined ? { intent: current.intent } : {}),
      status: reply && b.resolve === true && !deferResolveToReviewer ? 'resolved' : (current?.status ?? 'open'),
      pinned: current?.pinned ?? b.pinned ?? true,
      ...(current?.handoff !== undefined ? { handoff: current.handoff } : {}),
      ...(typeof current?.lastHandoffEpoch === 'number' ? { lastHandoffEpoch: current.lastHandoffEpoch } : {}),
      ...(current?.claim !== undefined ? { claim: reply && (b.resolve === true || current.claim?.principal === author) ? null : current.claim } : {}),
      reads: current?.reads ?? [],
      receipts,
      receipt,
      retainedFromVersion: receipts[0].version,
    };
    const next = [...all.filter(t => t.annotationId !== b.annotationId), result];
    requireThat(Buffer.byteLength(JSON.stringify(next)) <= this.limits.maxAnnotationBytes, 'limit', 'Annotation metadata byte budget reached.', { limit: 'maxAnnotationBytes', maximum: this.limits.maxAnnotationBytes });
    if (preview) preview.splice(0, preview.length, ...next);
    else await this.metadata.atomicJson(await this.file(), next);
    return deferResolveToReviewer ? { ...result, resolutionDeferredToReviewer: true } : result;
  }
  async prepareRestore(threads: any[]) {
    const current = await this.state(), report = [];
    const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
    const identity = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(s);
    requireThat(Array.isArray(threads) && new Set(threads.map(t => t?.annotationId)).size === threads.length, 'invalid', 'Archived annotation identities must be unique.');
    const archivedIds = new Set<string>(threads.map(t => String(t?.annotationId ?? '')));
    const preExistingRetained = current.filter(t => !archivedIds.has(t.annotationId)).length;
    for (const thread of threads) {
      requireThat(thread && identity(thread.annotationId) && Number.isSafeInteger(thread.version) && thread.version > 0 && Array.isArray(thread.messages) && thread.messages.length > 0 && thread.version >= thread.messages.length + (thread.decisions?.length ?? 0) && thread.anchor && thread.source && Array.isArray(thread.receipts), 'invalid', 'Invalid archived annotation.');
      requireThat(thread.status === undefined || thread.status === 'open' || thread.status === 'resolved', 'invalid', 'Invalid archived annotation status.');
      requireThat(thread.intent === undefined || (typeof thread.intent === 'string' && thread.intent.trim().length > 0 && thread.intent.length <= 120), 'invalid', 'Invalid archived annotation intent.');
      requireThat(thread.handoff === undefined || thread.handoff === null || (typeof thread.handoff === 'object' && (thread.handoff.epoch === undefined || (Number.isSafeInteger(thread.handoff.epoch) && thread.handoff.epoch > 0))), 'invalid', 'Invalid archived annotation handoff.');
      requireThat(thread.lastHandoffEpoch === undefined || (Number.isSafeInteger(thread.lastHandoffEpoch) && thread.lastHandoffEpoch >= 0), 'invalid', 'Invalid archived annotation handoff epoch.');
      const anchor = thread.anchor, source = thread.source;
      if (anchor.kind === 'document') {
        requireThat(hash(anchor.documentId) && Number.isSafeInteger(anchor.version) && anchor.version > 0 && Number.isSafeInteger(anchor.from) && anchor.from >= 0 && Number.isSafeInteger(anchor.to) && anchor.to >= anchor.from && source.kind === 'document' && source.source?.documentId === anchor.documentId && source.source?.version === anchor.version && source.from === anchor.from && source.to === anchor.to && typeof source.text === 'string' && source.text.length === anchor.to - anchor.from && hash(source.sha256), 'invalid', 'Invalid archived document anchor snapshot.');
      } else if (anchor.kind === 'resource') {
        requireThat(hash(anchor.resource?.id) && hash(anchor.resource?.version) && source.kind === 'resource' && canonical(source.resource) === canonical(anchor.resource), 'invalid', 'Invalid archived resource anchor.');
      } else if (anchor.kind === 'media') {
        requireThat(hash(anchor.resource?.id) && hash(anchor.resource?.version) && source.kind === 'media' && canonical(source.resource) === canonical(anchor.resource), 'invalid', 'Invalid archived media anchor.');
      } else if (anchor.kind === 'figure') {
        requireThat(Boolean(anchor.figure && (anchor.figure.revision || anchor.figure.sha256 || anchor.figure.cellId || anchor.figure.path)) && source.kind === 'figure' && canonical(source.figure) === canonical(anchor.figure), 'invalid', 'Invalid archived figure anchor.');
      } else if (anchor.kind === 'table') {
        const hasEntities = Array.isArray(anchor.entities) && anchor.entities.length > 0;
        const hasRowSnaps = Array.isArray(anchor.rowSnapshots) && anchor.rowSnapshots.length > 0;
        const hasColumns = Array.isArray(anchor.columns) && anchor.columns.length > 0;
        const hasFilter = Boolean(anchor.filter && typeof anchor.filter === 'object');
        requireThat(hash(anchor.resource?.id) && hash(anchor.resource?.version) && source.kind === 'table' && canonical(source.resource) === canonical(anchor.resource) && (hasEntities || hasRowSnaps || hasColumns || hasFilter), 'invalid', 'Invalid archived table anchor snapshot.');
        if (hasEntities) {
          requireThat(new Set(anchor.entities).size === anchor.entities.length && typeof source.entityKey === 'string' && Array.isArray(source.rows) && source.rows.length === anchor.entities.length && new Set(source.rows.map((r: any) => r[source.entityKey])).size === anchor.entities.length && source.rows.every((r: any) => anchor.entities.includes(r[source.entityKey])), 'invalid', 'Invalid archived table anchor snapshot.');
        }
        if (hasColumns) requireThat(anchor.columns.every((c: unknown) => typeof c === 'string'), 'invalid', 'Invalid archived table column anchor.');
        if (hasFilter) requireThat(typeof anchor.filter.column === 'string', 'invalid', 'Invalid archived table filter anchor.');
        if (hasRowSnaps) requireThat(anchor.rowSnapshots.every((s: unknown) => Boolean(s && typeof s === 'object')), 'invalid', 'Invalid archived table row snapshot anchor.');
      } else {
        requireThat(false, 'invalid', 'Invalid archived annotation anchor kind.');
      }
      const messages = new Set<string>();
      for (const [index, message] of thread.messages.entries()) {
        requireThat(hash(message?.id) && !messages.has(message.id) && typeof message.author === 'string' && typeof message.at === 'string' && (message.draft?.source?.kind === 'buffer' || message.draft?.source?.kind === 'inline') && typeof message.draft.text === 'string' && digest(message.draft.text) === message.draft.sha256 && (index === 0 ? !message.replyTo : messages.has(message.replyTo)), 'invalid', 'Invalid archived message or explicit reply relationship.');
        messages.add(message.id);
        requireThat(message.resources === undefined || index > 0 && Array.isArray(message.resources) && message.resources.length <= 16 && message.resources.every((r: any) => hash(r?.id) && hash(r?.version)) && new Set(message.resources.map((r: any) => r.id + '@' + r.version)).size === message.resources.length, 'invalid', 'Invalid archived reply resource references.');
      }
      const decisionIds = new Set<string>();
      requireThat(!thread.decisions || Array.isArray(thread.decisions) && thread.decisions.length <= this.limits.maxDecisions, 'invalid', 'Invalid archived decisions.');
      for (const d of thread.decisions ?? []) {
        const target = thread.messages.find((m: any) => m.id === d.targetMessageId);
        requireThat(hash(d.id) && !decisionIds.has(d.id) && typeof d.author === 'string' && typeof d.at === 'string' && ['accepted', 'needs-changes', 'withdrawn'].includes(d.status) && typeof d.reason === 'string' && (d.status !== 'needs-changes' || d.reason.trim()) && Number.isSafeInteger(d.version) && d.version <= thread.version && target?.author.startsWith('agent:') && Array.isArray(d.resources) && d.resources.length > 0 && d.resources.every((r: any) => target.resources?.some((t: any) => t.id === r.id && t.version === r.version)) && (!d.supersedes || decisionIds.has(d.supersedes)), 'invalid', 'Invalid archived review decision.');
        decisionIds.add(d.id);
      }
      requireThat(thread.receipts.length > 0 && thread.receipts.length <= this.limits.maxReceipts && new Set(thread.receipts.map((r: any) => r?.changeId)).size === thread.receipts.length && thread.receipts.every((r: any, index: number) => identity(r?.changeId) && hash(r.requestDigest) && r.version === thread.version - thread.receipts.length + index + 1 && typeof r.author === 'string' && typeof r.at === 'string') && thread.retainedFromVersion === thread.receipts[0].version, 'invalid', 'Invalid archived annotation receipt boundaries.');
      const old = current.find(t => t.annotationId === thread.annotationId);
      if (old) { report.push({ annotationId: thread.annotationId, state: canonical(old) === canonical(thread) ? 'available' : 'conflict' }); continue; }
      requireThat(current.length < this.limits.maxThreads && current.reduce((n, t) => n + t.messages.length, 0) + thread.messages.length <= this.limits.maxMessages, 'limit', 'Annotation restore exceeds retained state budgets.');
      current.push(thread); report.push({ annotationId: thread.annotationId, state: 'available' });
    }
    requireThat(Buffer.byteLength(JSON.stringify(current)) <= this.limits.maxAnnotationBytes, 'limit', 'Annotation restore exceeds byte budget.');
    return { state: current, report, preExistingRetained };
  }
  async commitRestore(prepared: { state: any[]; report: any[] }) {
    await this.metadata.atomicJson(await this.file(), prepared.state);
    return prepared.report;
  }
  async restore(threads: any[]) {
    const prepared = await this.prepareRestore(threads);
    return this.commitRestore(prepared);
  }
}
const content = readSkillFile(new URL('../skills/annotations-workspace/SKILL.md', import.meta.url)).body;
export const plugin = { entryVersion: '1.0', id: 'annotations', package: '@rho-workspace/plugin-annotations', version: '0.5.5', requires: ['documents'], capabilities: ['annotations'], presentation,
  components: [{ id: 'rho.feedback', version: '0.2.0', owner: 'rho-plugins.annotations', bindings: { draft: 'document' }, propsSchema: feedbackComposerPropsSchema, ui: './ui', presentation: { displayName: 'Feedback', description: 'Asks about selected objects and follows original delivery and linked replies.', readOnly: false, runsCode: false } }],
  operations: Object.entries(inputs).map(([method, inputSchema]) => ({ method, presentation: method === 'annotation.decide' ? { displayName: 'Record decision', description: 'Records the person’s decision about exact result versions.', readOnly: false, runsCode: false } : operationPresentation[method as keyof typeof operationPresentation], version: '2.0' as const, inputSchema, outputSchema: outputs[method as keyof typeof outputs], requires: ['documents'], effect: ['annotation.create', 'annotation.reply', 'annotation.update', 'annotation.delete', 'annotation.decide'].includes(method) ? 'metadata' as const : 'read' as const })),
  skills: [{
    id: 'annotations.workspace', version: '1.1', content, digest: digest(content), presentation: skillPresentation,
    intent: 'Submit and follow anchored feedback without rebasing the original message.',
    requires: ['annotation.create', 'annotation.read', 'annotation.list', 'annotation.reply', 'context.create', 'context.read'],
    example: {
      method: 'annotation.list',
      input: { projectId: 'the-open-project' }
    },
    failureRecipes: [
      { kind: 'stale', message: 'Anchor or thread advanced past the submitted version.', next: 'Read the thread, then reply with an explicit replyTo instead of moving the original anchor.' },
      { kind: 'scope', message: 'Selection or anchor is outside this binding.', next: 'Anchor inside the document or table the binding owns.' },
      { kind: 'invalid', message: 'Anchor range or entity key is malformed.', next: 'Use UTF-16 offsets for documents and a declared entity key for tables.' }
    ],
    verify: { command: 'npm run test:annotations', description: 'Submits anchored messages over versioned drafts, advances threads conditionally and keeps original snapshots.' }
  }]
};
