// Pure contract entry for cold, read-only local Agent & project Skill discovery.
// Scoped to the local machine (browser:local / operator); reading starts no Agent or Host.
const text = { type: 'string' }, count = { type: 'integer', minimum: 0 };
const obj = (properties: Record<string, any>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items: object, maxItems: number) => ({ type: 'array', items, maxItems });

export const localSkillLimits = {
  maxSkillDirs: 16,
  maxEntriesPerDir: 400,
  maxSkills: 500,
  maxFrontmatterBytes: 16384,
  maxReadBytes: 65536,
  maxDescriptionChars: 360,
  maxPackageFiles: 128,
  maxPackageDepth: 4,
  maxPreviewImageBytes: 262144,
  maxIconBytes: 65536,
  cacheTtlMs: 3000,
} as const;

export const localSkillSourceSchema = obj({
  scope: { enum: ['project', 'user'] },
  agent: text,
  displayPath: text,
  system: { type: 'boolean' },
}, ['scope', 'agent', 'displayPath']);

export const localSkillFileSchema = obj({
  path: text,
  bytes: count,
  kind: { enum: ['markdown', 'code', 'image', 'text', 'other'] },
});

export const localSkillSummarySchema = obj({
  id: { type: 'string', minLength: 1, maxLength: 200 },
  name: text,
  description: text,
  scope: { enum: ['project', 'user'] },
  agents: array(text, 16),
  displayPath: text,
  sources: array(localSkillSourceSchema, 16),
  bytes: count,
  modifiedAt: text,
  system: { type: 'boolean' },
  iconDataUrl: text,
  brandColor: text,
  defaultPrompt: text,
}, ['id', 'name', 'description', 'scope', 'agents', 'displayPath', 'sources', 'bytes', 'modifiedAt']);

export const localSkillDirSchema = obj({
  scope: { enum: ['project', 'user'] },
  agent: text,
  displayPath: text,
  count,
});

export const localSkillSchemas = {
  source: localSkillSourceSchema,
  file: localSkillFileSchema,
  summary: localSkillSummarySchema,
  dir: localSkillDirSchema,
};

export const localSkillOperations = {
  'agent.skills.list': {
    inputSchema: obj({}),
    outputSchema: obj({
      skills: array(localSkillSummarySchema, localSkillLimits.maxSkills),
      omitted: count,
      scannedDirs: array(localSkillDirSchema, localSkillLimits.maxSkillDirs),
    }),
    requires: [],
    effect: 'read' as const,
  },
  'agent.skills.read': {
    inputSchema: obj({
      id: { type: 'string', minLength: 1, maxLength: 200 },
      file: { type: 'string', minLength: 1, maxLength: 512 },
    }, ['id']),
    outputSchema: obj({
      skill: localSkillSummarySchema,
      activeFile: text,
      content: text,
      bytes: count,
      truncated: { type: 'boolean' },
      binary: { type: 'boolean' },
      dataUrl: text,
      files: array(localSkillFileSchema, localSkillLimits.maxPackageFiles),
      omittedFiles: count,
    }, ['skill', 'activeFile', 'content', 'bytes', 'truncated', 'files', 'omittedFiles']),
    requires: [],
    effect: 'read' as const,
  },
};
