export interface SkillFile {
  name: string;
  description: string;
  body: string;
  source: string;
}

const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Only the top-level text fields consumed by Skill readers. The public file
// validator also checks every declaration line and the body below.
function scalar(text: string): string {
  if (/^'.*'$/.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/.test(text)) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  return text;
}

function metadata(content: string, source?: string) {
  const strict = source !== undefined;
  const text = strict ? content : content.replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) {
    if (strict) throw new Error('Skill file ' + source + ' must start with YAML frontmatter.');
    return { name: null, description: null, body: content };
  }
  const lines = match[1]!.split(/\r?\n/);
  const fields = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]!);
    if (strict && (!pair || !/^[a-z][a-z0-9-]*$/.test(pair[1]!))) {
      throw new Error('Skill file ' + source + ' has invalid frontmatter.');
    }
    if (!pair) continue;
    const key = pair[1]!.toLowerCase();
    const raw = pair[2]!.trim();
    const block = !raw || /^[>|][-+]?$/.test(raw);
    const parts = block ? [] : [raw];
    while (i + 1 < lines.length) {
      const next = lines[i + 1]!;
      if (!/^\s+\S/.test(next) && !(block && !next.trim())) break;
      if (strict && !block) break;
      parts.push(next.trim());
      i++;
    }
    const joined = raw.startsWith('|') ? parts.join('\n') : parts.filter(Boolean).join(' ');
    fields.set(key, block ? joined.trim() : scalar(joined));
  }
  return { name: fields.get('name') ?? null, description: fields.get('description') ?? null,
    body: text.slice(match[0].length).replace(/^\r?\n/, '') };
}

export function readSkillMetadata(content: string) {
  return metadata(content);
}

export function parseSkillFile(source: string, content: string): SkillFile {
  const { name, description, body: rawBody } = metadata(content, source);
  if (!name || !namePattern.test(name)) throw new Error(`Skill file ${source} needs a lowercase hyphenated name.`);
  if (!description || /[\r\n]/.test(description)) throw new Error(`Skill file ${source} needs a one-line description.`);
  const body = rawBody.trimEnd();
  if (!/^#\s+\S/m.test(body)) throw new Error(`Skill file ${source} needs an H1 title.`);
  if (!body) throw new Error(`Skill file ${source} needs instructions after its frontmatter.`);
  return { name, description, body, source };
}
