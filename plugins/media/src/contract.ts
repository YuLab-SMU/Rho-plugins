import { objectSchema as obj, text } from '@rho-workspace/plugin-contracts';
export const mimeTypeSchema = { enum: [
  'image/png', 'image/jpeg', 'image/svg+xml', 'application/pdf',
  'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'image/tiff',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
] };
export const declarationSchema = obj({ path: text, kind: { const: 'media' }, format: obj({ mimeType: mimeTypeSchema, pages: { type: 'integer', minimum: 1 }, width: { type: 'number', exclusiveMinimum: 0 }, height: { type: 'number', exclusiveMinimum: 0 } }, ['mimeType']) });
