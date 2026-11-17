export interface SkillFile {
  name: string;
  description: string;
  body: string;
  source: string;
}

const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

function parseValue(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) return trimmed.slice(1, -1);
  return trimmed;
}

export function parseSkillFile(source: string, content: string): SkillFile {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n(?:\r?\n)?([\s\S]*)$/);
  if (!match) throw new Error(`Skill file ${source} must start with YAML frontmatter.`);
  const frontmatter = match[1];
  const rawBody = match[2];
  if (frontmatter === undefined || rawBody === undefined) throw new Error(`Skill file ${source} has invalid frontmatter.`);
  const fields = new Map<string, string>();
  for (const line of frontmatter.split(/\r?\n/)) {
    const field = line.match(/^([a-z][a-z0-9-]*):\s*(.*)$/);
    const key = field?.[1];
    const value = field?.[2];
    if (key === undefined || value === undefined) throw new Error(`Skill file ${source} has invalid frontmatter.`);
    fields.set(key, parseValue(value));
  }
  const name = fields.get('name') ?? '';
  const description = fields.get('description') ?? '';
  if (!namePattern.test(name)) throw new Error(`Skill file ${source} needs a lowercase hyphenated name.`);
  if (!description || /[\r\n]/.test(description)) throw new Error(`Skill file ${source} needs a one-line description.`);
  const body = rawBody.trimEnd();
  if (!/^#\s+\S/m.test(body)) throw new Error(`Skill file ${source} needs an H1 title.`);
  if (!body) throw new Error(`Skill file ${source} needs instructions after its frontmatter.`);
  return { name, description, body, source };
}
