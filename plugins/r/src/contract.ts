import { objectSchema as obj, text, version, refSchema, declarationEnvelopeSchema } from '@rho-workspace/plugin-contracts';
export const scriptSchema = { oneOf: [
  obj({ kind: { const: 'disk' }, path: text, digest: version }),
  obj({ kind: { const: 'buffer' }, documentId: version, version: { type: 'integer', minimum: 1 } })
] };
export const declarationSchema = obj({ path: text, kind: { const: 'object' }, format: obj({ encoding: { const: 'json' }, observation: { const: 'exported-snapshot' }, classes: { type: 'array', items: text, maxItems: 32 } }) });
// The run must name public settings explicitly. Ordinary private environment
// names, including credentials, are outside this opt-in channel.
export const publicSettingPattern = '^RHO_PUBLIC_(?![A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL|PRIVATE))[A-Z][A-Z0-9_]{0,51}$';
export const packageName = '^[A-Za-z][A-Za-z0-9.]{0,63}$';
export const libraryName = '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$';
export const functionName = '^[A-Za-z][A-Za-z0-9._]{0,63}$';
const choices = (pattern: string) => ({ type: 'array', uniqueItems: true, minItems: 1, maxItems: 4, items: { type: 'string', pattern } });
export const observationSchema = obj({
  publicSettings: { type: 'array', uniqueItems: true, maxItems: 8, items: { type: 'string', pattern: publicSettingPattern } },
  followRscript: { type: 'boolean' },
  packages: { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true, items: obj({
    name: { type: 'string', pattern: packageName }, libraries: choices(libraryName), functions: choices(functionName),
  }) },
}, ['publicSettings']);
// Foreign declaration and requirement schemas are supplied by the composition.
// The native owners still validate their data through injected service ports.
export function createExecutionInputSchema(declarationSchema: object = declarationEnvelopeSchema, requirementsSchema: object = { type: 'array', items: { type: 'object' }, maxItems: 64, uniqueItems: true }) {
  return obj({ script: scriptSchema, args: { type: 'array', maxItems: 64, items: { oneOf: [{ type: 'string', maxLength: 4096 }, obj({ resource: refSchema })] } }, requirements: requirementsSchema, artifacts: { type: 'array', items: declarationSchema, maxItems: 128 }, completion: { anyOf: [text, { type: 'null' }] },
    observeDependencies: observationSchema,
  }, ['script', 'args', 'requirements', 'artifacts', 'completion']);
}
