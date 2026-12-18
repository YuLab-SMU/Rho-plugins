import { readFileSync } from 'node:fs';
import { parseSkillFile } from '@rho-workspace/plugin-contracts';
import { skillPresentation, presentation, operationPresentation, viewPresentation } from './presentation.js';
import { operationContracts } from './operations.js';
import { objectSchema as obj, text, publicResource, requireThat, type ResourceRef, type TableReader, digest } from '@rho-workspace/plugin-contracts';
const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));

const declaredSkill = (id: string, content: string, version = '1.0') => ({ id, version, content, digest: digest(content) });
export const chartLimits = { maxPoints: 20000 };
export class Charts {
  limits: typeof chartLimits;
  constructor(public tables: TableReader, limits: Partial<typeof chartLimits> = {}) { this.limits = { ...chartLimits, ...limits }; }
  async plot(ref: ResourceRef, x: string, y: string, maxPoints = this.limits.maxPoints, keyColumn?: string) {
    requireThat(Number.isSafeInteger(maxPoints) && maxPoints > 0 && maxPoints <= this.limits.maxPoints, 'limit', 'Plot request exceeds the point budget.', { limit: 'maxPoints', maximum: this.limits.maxPoints });
    const table = await this.tables.rows(ref);
    let entityKey = table.entityKey;
    let namespace = table.namespace;
    let lexicalKey = false;
    if (!entityKey && keyColumn) {
      requireThat(table.columns.some(c => c.name === keyColumn), 'invalid', 'Choose an existing column as the row key.');
      const seen = new Set<string>();
      for (const r of table.rows) {
        const raw = r[keyColumn];
        const k = raw === null || raw === undefined ? '' : String(raw).trim();
        requireThat(k.length > 0 && !seen.has(k), 'condition', `Column "${keyColumn}" must contain non-empty unique values to identify points.`);
        seen.add(k);
      }
      entityKey = keyColumn;
      namespace = `csv:${keyColumn}`;
      lexicalKey = true;
    }
    requireThat(entityKey, 'condition', 'Entity interaction requires an explicit unique key and namespace.');
    const xCol = table.columns.find(c => c.name === x);
    const yCol = table.columns.find(c => c.name === y);
    requireThat(Boolean(xCol && yCol), 'invalid', 'Declare numeric scatter coordinate fields.');
    const parseCoord = (col: { type: string }, raw: unknown): number | null => {
      if (raw === null || raw === undefined || raw === '') return null;
      if (col.type === 'number') return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
      const trimmed = String(raw).trim();
      if (!trimmed || /^(na|nan|null)$/i.test(trimmed)) return null;
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    };
    if (!lexicalKey) {
      requireThat(xCol!.type === 'number' && yCol!.type === 'number', 'invalid', 'Declare numeric scatter coordinate fields.');
    } else {
      const hasX = table.rows.some(r => parseCoord(xCol!, r[x]) !== null);
      const hasY = table.rows.some(r => parseCoord(yCol!, r[y]) !== null);
      requireThat(hasX && hasY, 'invalid', 'Declare numeric scatter coordinate fields.');
    }
    const stride = Math.max(1, Math.ceil(table.rows.length / maxPoints));
    return {
      resource: publicResource(table.resource),
      spec: { type: 'scatter', entityKey, namespace, x, y, missing: 'null' },
      points: table.rows.filter((_, i) => i % stride === 0).map(r => ({
        key: String(r[entityKey!]),
        x: parseCoord(xCol!, r[x]),
        y: parseCoord(yCol!, r[y]),
      })),
      originalPoints: table.rows.length,
      downsampled: stride > 1,
      method: stride > 1 ? 'deterministic-stride' : 'none',
    };
  }
}
export function validateComponentBindings(id: string, props: Record<string, unknown>, resources: Record<string, { format?: unknown }>) {
  if (id !== 'rho.scatter') return;
  const f = resources.data?.format as { key?: unknown; columns: { name: string; type: string }[] } | undefined;
  const keyColumn = typeof props.keyColumn === 'string' && props.keyColumn.trim() ? props.keyColumn.trim() : '';
  if (f?.key) {
    requireThat([props.x, props.y].every(name => f.columns.some(c => c.name === name && c.type === 'number')), 'condition', 'Scatter entries require an explicit entity key and two declared numeric columns.');
  } else {
    requireThat(Boolean(keyColumn && f?.columns?.some(c => c.name === keyColumn) && [props.x, props.y].every(name => f.columns.some(c => c.name === name))), 'condition', 'Scatter entries require an explicit entity key and two declared numeric columns.');
  }
}
const chartsSkillContent = readSkillFile(new URL('../skills/charts-workspace/SKILL.md', import.meta.url)).body;
const chartsSkill = {
  ...declaredSkill('charts.workspace', chartsSkillContent, '1.1'),
  intent: 'Plot two numeric columns of one table version, bounded and reproducible.',
  requires: ['data.plot', 'data.page', 'resource.register'],
  example: {
    method: 'data.plot',
    input: { resource: { id: '4702434457c0465d6dfbb54793b62d327c9aa4f419be2f5fc6cf92c6918eeaf1', version: '3f9d2b0e1a4c5f6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5' }, x: 'value', y: 'value', maxPoints: 1000 }
  },
  failureRecipes: [
    { kind: 'condition', message: 'Entity interaction requires an explicit unique key and namespace.', next: 'Register the table with a key column and namespace before plotting it.' },
    { kind: 'invalid', message: 'Declare numeric scatter coordinate fields.', next: 'Name two columns declared as number; a string column cannot be a coordinate.' },
    { kind: 'stale', message: 'Resource version changed.', next: 'Re-register the current bytes and plot the new version.' },
    { kind: 'limit', message: 'Plot request exceeds the point budget.', next: 'Lower maxPoints or accept the deterministic downsample the reply reports.' }
  ],
  verify: { command: 'npm run test:charts', description: 'A plot names the exact table version it read, downsamples to the point budget, and a changed file makes the version stale.' }
};
export const plugin = { entryVersion: '1.0', id: 'charts', package: '@rho-workspace/plugin-charts', version: '0.4.1', requires: ['tables'], capabilities: ['charts'], presentation,
  operations: Object.entries(operationContracts).map(([method, contract]) => ({ method, presentation: operationPresentation[method as keyof typeof operationPresentation], version: '2.0' as const, ...structuredClone(contract), requires: [...contract.requires] })), skills: [{ ...chartsSkill, presentation: skillPresentation }],
  components: [{ id: 'rho.scatter', version: '0.2.0', owner: 'rho-plugins.scatter', bindings: { data: 'table' }, ui: './ui', presentation: viewPresentation, propsSchema: obj({ title: text, x: text, y: text, keyColumn: text }, ['title', 'x', 'y']) }] };
