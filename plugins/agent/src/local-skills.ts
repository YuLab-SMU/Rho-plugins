import * as fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { localSkillLimits } from './local-skills-contract.js';

export { localSkillLimits } from './local-skills-contract.js';

export interface LocalSkillSource {
  scope: 'project' | 'user';
  agent: string;
  displayPath: string;
  system?: boolean;
}

export interface LocalSkillSummary {
  id: string;
  name: string;
  description: string;
  scope: 'project' | 'user';
  agents: string[];
  displayPath: string;
  sources: LocalSkillSource[];
  bytes: number;
  modifiedAt: string;
  system?: boolean;
}

export interface LocalSkillDirSummary {
  scope: 'project' | 'user';
  agent: string;
  displayPath: string;
  count: number;
}

export interface LocalSkillListResult {
  skills: LocalSkillSummary[];
  omitted: number;
  scannedDirs: LocalSkillDirSummary[];
}

export interface LocalSkillReadResult {
  skill: LocalSkillSummary;
  content: string;
  bytes: number;
  truncated: boolean;
}

export interface LocalSkillRoots {
  home?: string;
  codexHome?: string;
  claudeConfigDir?: string;
  antigravityDir?: string;
  opencodeConfigDir?: string;
  cursorDir?: string;
  workbuddyDir?: string;
  codebuddyDir?: string;
  includeUserHomes?: boolean;
}

interface CandidateRoot {
  dir: string;
  scope: 'project' | 'user';
  agent: string;
  boundary: string;
  allowSystemSubdir?: boolean;
}

interface IndexedSkill {
  summary: LocalSkillSummary;
  filePath: string;
  boundary: string;
}

interface CacheEntry {
  at: number;
  dirStamp: string;
  indexed: IndexedSkill[];
  omitted: number;
  scannedDirs: LocalSkillDirSummary[];
}

const listCache = new Map<string, CacheEntry>();

function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function insideBoundary(boundary: string, target: string): boolean {
  const rel = path.relative(boundary, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toDisplayPath(filePath: string, projectRoot: string, home: string, scope: 'project' | 'user'): string {
  const norm = (value: string) => value.split(path.sep).join('/');
  if (scope === 'project') {
    const rel = path.relative(projectRoot, filePath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return norm(rel);
  }
  const homeRel = path.relative(home, filePath);
  if (homeRel === '') return '~';
  if (!homeRel.startsWith('..') && !path.isAbsolute(homeRel)) return '~/' + norm(homeRel);
  return norm(filePath);
}

function readHeadUtf8(filePath: string, maxBytes: number): { text: string; bytes: number; mtimeMs: number; truncated: boolean } | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    fd = fs.openSync(filePath, 'r');
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      text: buf.subarray(0, offset).toString('utf8'),
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      truncated: stat.size > offset,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function cleanDescription(value: string): string {
  const single = value.replace(/\s+/g, ' ').trim();
  if (single.length <= localSkillLimits.maxDescriptionChars) return single;
  return single.slice(0, localSkillLimits.maxDescriptionChars - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…';
}

export function parseSkillFrontmatter(text: string, fallbackName: string): { name: string; description: string } {
  const normalized = text.replace(/^\uFEFF/, '');
  const fm = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let name = '';
  let description = '';
  let body = normalized;
  if (fm) {
    body = normalized.slice(fm[0].length);
    const lines = fm[1]!.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!match) continue;
      const key = match[1]!.toLowerCase();
      const rest = match[2]!.trim();
      if (key !== 'name' && key !== 'description') continue;
      if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-' || rest === '|+' || rest === '>+' || rest === '') {
        const blockLines: string[] = [];
        let baseIndent: number | null = null;
        while (i + 1 < lines.length) {
          const next = lines[i + 1]!;
          if (next.trim() === '') {
            blockLines.push('');
            i++;
            continue;
          }
          const indentMatch = next.match(/^(\s+)(.*)$/);
          if (!indentMatch) break;
          if (baseIndent === null) baseIndent = indentMatch[1]!.length;
          if (indentMatch[1]!.length < baseIndent) break;
          blockLines.push(next.slice(baseIndent).trim());
          i++;
        }
        const joined = blockLines.filter(Boolean).join(' ').trim();
        if (key === 'name' && joined) name = stripQuotes(joined);
        if (key === 'description' && joined) description = stripQuotes(joined);
      } else {
        // Also collect YAML indented continuation lines for wrapped scalars.
        const cont: string[] = [rest];
        while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) {
          cont.push(lines[i + 1]!.trim());
          i++;
        }
        const value = stripQuotes(cont.join(' '));
        if (key === 'name' && value) name = value;
        if (key === 'description' && value) description = value;
      }
    }
  }
  if (!name) name = fallbackName;
  if (!description) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('<!--') || line.startsWith('```')) continue;
      description = line.replace(/[*_`[\]]/g, '');
      break;
    }
  }
  return {
    name: name.replace(/[\r\n]/g, ' ').trim().slice(0, 120) || fallbackName,
    description: cleanDescription(description),
  };
}

function candidateRoots(projectRoot: string, roots: LocalSkillRoots = {}): { home: string; resolvedProject: string; candidates: CandidateRoot[] } {
  const homeRaw = roots.home ?? homedir();
  const home = safeRealpath(homeRaw) ?? path.resolve(homeRaw);
  const resolvedProject = safeRealpath(projectRoot) ?? path.resolve(projectRoot);
  const codexHome = roots.codexHome ?? process.env.CODEX_HOME ?? path.join(home, '.codex');
  const claudeConfigDir = roots.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude');
  const antigravityDir = roots.antigravityDir ?? process.env.ANTIGRAVITY_DIR ?? path.join(home, '.gemini', 'antigravity');
  const opencodeConfigDir = roots.opencodeConfigDir ?? path.join(home, '.config', 'opencode');
  const cursorDir = roots.cursorDir ?? path.join(home, '.cursor');
  const workbuddyDir = roots.workbuddyDir ?? path.join(home, '.workbuddy');
  const codebuddyDir = roots.codebuddyDir ?? path.join(home, '.codebuddy');

  const candidates: CandidateRoot[] = [
    { dir: path.join(resolvedProject, '.claude', 'skills'), scope: 'project', agent: 'claude-code', boundary: resolvedProject },
    { dir: path.join(resolvedProject, '.agents', 'skills'), scope: 'project', agent: 'agents', boundary: resolvedProject },
    { dir: path.join(resolvedProject, '.codex', 'skills'), scope: 'project', agent: 'codex', boundary: resolvedProject },
  ];

  if (roots.includeUserHomes !== false) {
    const userBoundary = home;
    const addUser = (dir: string, agent: string, allowSystemSubdir = false) => {
      const boundary = safeRealpath(dir) ?? path.resolve(dir);
      // Allow custom override dirs (e.g. CODEX_HOME in tests) to serve as their own boundary
      // alongside $HOME, while keeping every skill symlink confined to home or that configured root.
      candidates.push({
        dir,
        scope: 'user',
        agent,
        boundary: insideBoundary(userBoundary, boundary) ? userBoundary : boundary,
        allowSystemSubdir,
      });
    };
    addUser(path.join(codexHome, 'skills'), 'codex', true);
    addUser(path.join(claudeConfigDir, 'skills'), 'claude-code');
    addUser(path.join(home, '.agents', 'skills'), 'agents');
    addUser(path.join(antigravityDir, 'skills'), 'antigravity');
    addUser(path.join(opencodeConfigDir, 'skills'), 'opencode');
    addUser(path.join(cursorDir, 'skills'), 'cursor');
    addUser(path.join(workbuddyDir, 'skills'), 'workbuddy');
    addUser(path.join(codebuddyDir, 'skills'), 'workbuddy');
  }

  return { home, resolvedProject, candidates: candidates.slice(0, localSkillLimits.maxSkillDirs) };
}

function computeDirStamp(candidates: CandidateRoot[]): string {
  return candidates.map(c => {
    try {
      const st = fs.statSync(c.dir);
      let sysStamp = '';
      if (c.allowSystemSubdir) {
        try {
          sysStamp = ':' + Math.trunc(fs.statSync(path.join(c.dir, '.system')).mtimeMs);
        } catch {}
      }
      return `${c.dir}:${Math.trunc(st.mtimeMs)}${sysStamp}`;
    } catch {
      return `${c.dir}:missing`;
    }
  }).join('|');
}

function scanSkillFolder(
  containerDir: string,
  candidate: CandidateRoot,
  resolvedProject: string,
  home: string,
  system: boolean,
  onSkill: (entry: { name: string; description: string; filePath: string; displayPath: string; bytes: number; modifiedAt: string; scope: 'project' | 'user'; agent: string; boundary: string; system: boolean }) => void,
): { count: number; omitted: number } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(containerDir, { withFileTypes: true });
  } catch {
    return { count: 0, omitted: 0 };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  let omitted = 0;
  let count = 0;
  const maxEntries = localSkillLimits.maxEntriesPerDir;
  if (entries.length > maxEntries) {
    omitted += entries.length - maxEntries;
    entries = entries.slice(0, maxEntries);
  }
  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith('.')) continue;
    const rawSubdir = path.join(containerDir, entry.name);
    const realSubdir = safeRealpath(rawSubdir);
    if (!realSubdir) continue;
    if (!insideBoundary(candidate.boundary, realSubdir)) continue;
    let stat: fs.Stats;
    try { stat = fs.statSync(realSubdir); } catch { continue; }
    if (!stat.isDirectory()) continue;

    const rawSkillFile = path.join(rawSubdir, 'SKILL.md');
    const realSkillFile = safeRealpath(rawSkillFile);
    if (!realSkillFile || !insideBoundary(candidate.boundary, realSkillFile)) continue;
    const head = readHeadUtf8(realSkillFile, localSkillLimits.maxFrontmatterBytes);
    if (!head) continue;
    const parsed = parseSkillFrontmatter(head.text, entry.name);
    const displayPath = toDisplayPath(rawSkillFile, resolvedProject, home, candidate.scope);
    count++;
    onSkill({
      name: parsed.name,
      description: parsed.description,
      filePath: realSkillFile,
      displayPath,
      bytes: head.bytes,
      modifiedAt: new Date(head.mtimeMs).toISOString(),
      scope: candidate.scope,
      agent: candidate.agent,
      boundary: candidate.boundary,
      system,
    });
  }
  return { count, omitted };
}

function indexLocalAgentSkills(projectRoot: string, roots: LocalSkillRoots = {}): CacheEntry {
  const { home, resolvedProject, candidates } = candidateRoots(projectRoot, roots);
  const cacheKey = `${resolvedProject}\0${candidates.map(c => c.dir).join('\0')}`;
  const dirStamp = computeDirStamp(candidates);
  const now = Date.now();
  const cached = listCache.get(cacheKey);
  if (cached && cached.dirStamp === dirStamp && now - cached.at < localSkillLimits.cacheTtlMs) {
    return cached;
  }

  const byKey = new Map<string, IndexedSkill>();
  const scannedDirs: LocalSkillDirSummary[] = [];
  let omitted = 0;

  const accept = (item: { name: string; description: string; filePath: string; displayPath: string; bytes: number; modifiedAt: string; scope: 'project' | 'user'; agent: string; boundary: string; system: boolean }) => {
    const slug = item.name.toLowerCase();
    const idKey = `${item.scope}:${slug}`;
    const existing = byKey.get(idKey);
    const source: LocalSkillSource = {
      scope: item.scope,
      agent: item.agent,
      displayPath: item.displayPath,
      ...(item.system ? { system: true } : {}),
    };
    if (existing) {
      if (!existing.summary.agents.includes(item.agent)) existing.summary.agents.push(item.agent);
      if (!existing.summary.sources.some(s => s.displayPath === source.displayPath && s.agent === source.agent)) {
        if (existing.summary.sources.length < 16) existing.summary.sources.push(source);
      }
      if (!existing.summary.description && item.description) existing.summary.description = item.description;
      if (existing.summary.system && !item.system) existing.summary.system = false;
      return;
    }
    if (byKey.size >= localSkillLimits.maxSkills) {
      omitted++;
      return;
    }
    const safeIdPart = slug.replace(/[^a-z0-9._:@/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 160) || 'skill';
    let id = `local:${item.scope}:${safeIdPart}`;
    let suffix = 2;
    while ([...byKey.values()].some(v => v.summary.id === id)) {
      id = `local:${item.scope}:${safeIdPart.slice(0, 150)}-${suffix++}`;
    }
    byKey.set(idKey, {
      filePath: item.filePath,
      boundary: item.boundary,
      summary: {
        id,
        name: item.name,
        description: item.description,
        scope: item.scope,
        agents: [item.agent],
        displayPath: item.displayPath,
        sources: [source],
        bytes: item.bytes,
        modifiedAt: item.modifiedAt,
        ...(item.system ? { system: true } : {}),
      },
    });
  };

  for (const candidate of candidates) {
    let dirExists = false;
    try { dirExists = fs.statSync(candidate.dir).isDirectory(); } catch { dirExists = false; }
    if (!dirExists) continue;
    const primary = scanSkillFolder(candidate.dir, candidate, resolvedProject, home, false, accept);
    let totalCount = primary.count;
    omitted += primary.omitted;
    if (candidate.allowSystemSubdir) {
      const sysDir = path.join(candidate.dir, '.system');
      const sys = scanSkillFolder(sysDir, candidate, resolvedProject, home, true, accept);
      totalCount += sys.count;
      omitted += sys.omitted;
    }
    scannedDirs.push({
      scope: candidate.scope,
      agent: candidate.agent,
      displayPath: toDisplayPath(candidate.dir, resolvedProject, home, candidate.scope),
      count: totalCount,
    });
  }

  const indexed = [...byKey.values()].sort((a, b) => {
    if (a.summary.scope !== b.summary.scope) return a.summary.scope === 'project' ? -1 : 1;
    if (Boolean(a.summary.system) !== Boolean(b.summary.system)) return a.summary.system ? 1 : -1;
    return a.summary.name.localeCompare(b.summary.name);
  });

  const result: CacheEntry = { at: now, dirStamp, indexed, omitted, scannedDirs };
  listCache.set(cacheKey, result);
  if (listCache.size > 32) listCache.delete(listCache.keys().next().value!);
  return result;
}

/** Cold, read-only local Agent & project Skill inventory. Never starts an Agent or Host. */
export function listLocalAgentSkills(projectRoot: string, roots: LocalSkillRoots = {}): LocalSkillListResult {
  const entry = indexLocalAgentSkills(projectRoot, roots);
  return {
    skills: entry.indexed.map(item => structuredClone(item.summary)),
    omitted: entry.omitted,
    scannedDirs: structuredClone(entry.scannedDirs),
  };
}

/** Cold, whitelist-only read of one indexed local Agent/project SKILL.md body (bounded to maxReadBytes). */
export function readLocalAgentSkill(projectRoot: string, id: string, roots: LocalSkillRoots = {}): LocalSkillReadResult | null {
  const entry = indexLocalAgentSkills(projectRoot, roots);
  const hit = entry.indexed.find(item => item.summary.id === id);
  if (!hit) return null;
  const real = safeRealpath(hit.filePath);
  if (!real || !insideBoundary(hit.boundary, real)) return null;
  const body = readHeadUtf8(real, localSkillLimits.maxReadBytes);
  if (!body) return null;
  return {
    skill: structuredClone(hit.summary),
    content: body.text,
    bytes: body.bytes,
    truncated: body.truncated,
  };
}

/** Clear in-memory directory cache (used by tests). */
export function clearLocalSkillCache() {
  listCache.clear();
}
