import * as fs from 'node:fs/promises';
import { atomicJson, readJson, requireThat, stateDirectory } from './common.js';

// Paths remain the owner's stable identifiers. The application binds an
// allowlisted set to records and never passes a connection to the owner.
export interface MetadataPort {
  rhoDirectory: string;
  handles(file: string): boolean;
  names(directory: string): string[];
  read(file: string): unknown;
  write(rows: { file: string; value: unknown }[]): Promise<void>;
}
function missing(): never {
  throw Object.assign(new Error('No such metadata record.'), { code: 'ENOENT' });
}
export class MetadataFiles {
  constructor(private port?: MetadataPort) {}
  get rho() { return this.port?.rhoDirectory ?? '.rho/rho'; }
  directory(root: string, sub = '') { return stateDirectory(root, this.rho + (sub ? '/' + sub : '')); }
  handles(file: string) { return !!this.port?.handles(file); }
  async readJson<T>(file: string, fallback?: T): Promise<T> {
    if (!this.port?.handles(file)) return readJson(file, fallback);
    const value = this.port.read(file);
    if (value !== undefined) return value as T;
    return fallback !== undefined ? fallback : missing();
  }
  async atomicJson(file: string, value: unknown) {
    if (!this.port?.handles(file)) return atomicJson(file, value);
    requireThat(value != null, 'invalid', 'Expected a metadata record.');
    await this.port.write([{ file, value }]);
  }
  // A single compare-and-swap covers all related records of one owner.
  async commit(rows: { file: string; value: unknown }[]) {
    requireThat(this.port && rows.length && rows.every(row => this.handles(row.file)), 'scope', 'Expected records from this owner.');
    await this.port.write(rows);
  }
  async text(file: string) {
    if (!this.port?.handles(file)) return fs.readFile(file, 'utf8');
    const value = this.port.read(file) ?? missing();
    requireThat(typeof value === 'string', 'storage', 'Expected an encoded document base.');
    return Buffer.from(value, 'base64').toString('utf8');
  }
  async remove(file: string) {
    if (!this.port?.handles(file)) return fs.rm(file, { force: true });
    await this.port.write([{ file, value: null }]);
  }
  async stat(file: string) {
    if (!this.port?.handles(file)) return fs.stat(file);
    const value = this.port.read(file) ?? missing();
    return { size: file.endsWith('.base') ? Buffer.byteLength(String(value), 'base64') : Buffer.byteLength(JSON.stringify(value)) + 1 };
  }
  async names(directory: string) {
    if (!this.port) return fs.readdir(directory);
    const names = this.port.names(directory);
    const files = await fs.readdir(directory).catch(err => {
      if (err.code === 'ENOENT' && names.length) return [] as string[];
      throw err;
    });
    return [...new Set([...files, ...names])].sort();
  }
}
export const fileMetadata = new MetadataFiles();
