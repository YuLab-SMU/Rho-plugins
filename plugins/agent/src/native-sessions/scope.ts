import path from 'node:path';
import type { ExternalTurn } from '../external-session.js';
import { realpath } from './shared.js';

const secretPatterns: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
  /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
  /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{16,})(["']?)/gi
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  out = out.replace(secretPatterns[0]!, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(secretPatterns[1]!, 'Bearer [REDACTED]');
  out = out.replace(secretPatterns[2]!, '[REDACTED_KEY]');
  out = out.replace(secretPatterns[3]!, '$1[REDACTED]$3');
  out = out.replace(secretPatterns[4]!, '$1[REDACTED]$3');
  return out;
}

export interface AllowedRoots { root: string; sources?: ReadonlyArray<{ id: string; root: string }> | null }
export function confineProjectPath(candidate: string, scope: AllowedRoots): string | null {
  const raw = candidate.trim();
  if (!raw || raw.length > 2048) return null;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const checkInside = (absOrRel: string, baseRoot: string, prefix = ''): string | null => {
    const base = norm(realpath(baseRoot));
    const resolved = path.isAbsolute(absOrRel) || /^[A-Za-z]:[\\/]/.test(absOrRel)
      ? norm(path.resolve(absOrRel))
      : norm(path.resolve(base, absOrRel));
    const sameCase = process.platform === 'win32'
      ? resolved.toLowerCase().startsWith((base + '/').toLowerCase())
      : resolved.startsWith(base + '/');
    if (!sameCase) return null;
    const rel = resolved.slice(base.length + 1);
    if (!rel || rel.split('/').some(part => part === '..' || part === '.rho' || part === '.git' || part === '')) return null;
    return prefix ? `${prefix}/${rel}` : rel;
  };
  if (raw.startsWith('@')) {
    const slash = raw.indexOf('/');
    if (slash <= 1) return null;
    const id = raw.slice(1, slash), sub = raw.slice(slash + 1);
    const src = (scope.sources ?? []).find(s => s.id === id);
    return src ? checkInside(sub, src.root, '@' + src.id) : null;
  }
  const inMain = checkInside(raw, scope.root);
  if (inMain !== null) return inMain;
  for (const src of scope.sources ?? []) {
    const inSrc = checkInside(raw, src.root, '@' + src.id);
    if (inSrc !== null) return inSrc;
  }
  return null;
}

export function sanitizeExternalTurn(turn: ExternalTurn, scope: AllowedRoots): ExternalTurn {
  return {
    ...turn,
    prompt: redactSecrets(turn.prompt),
    reply: redactSecrets(turn.reply),
    messages: turn.messages.map(m => ({ at: m.at, text: redactSecrets(m.text) })),
    tools: turn.tools.map(t => ({
      ...t,
      detail: redactSecrets(t.detail),
      output: redactSecrets(t.output),
      paths: t.paths.map(p => confineProjectPath(p, scope)).filter((p): p is string => p !== null)
    })),
    results: turn.results
      .map(r => { const p = confineProjectPath(r.path, scope); return p ? { ...r, path: p } : null; })
      .filter((r): r is NonNullable<typeof r> => r !== null)
  };
}
