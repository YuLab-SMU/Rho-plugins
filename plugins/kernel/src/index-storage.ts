import * as fs from 'node:fs/promises';
import path from 'node:path';
import { requireThat, VersionedJsonIndex, type ProjectRecords } from '@rho-workspace/plugin-contracts';
import { KernelRecordIndex } from './record-index.js';

type Counter = 'cells' | 'receipts' | 'retired' | 'pages';
type Storage = Pick<VersionedJsonIndex<Counter>, 'read' | 'save'> & {
  beforePages?: (folder: string) => Promise<void>;
  collect: boolean;
};

async function entry(file: string) {
  return fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

// The standalone API may read a legacy index while migration inventories it.
// A stop marker or an interrupted migration must never select a second writer.
export async function requireStandalone(folder: string, write = false) {
  const rho = path.dirname(path.dirname(folder));
  const marker = await entry(path.join(rho, 'rho'));
  requireThat((!marker || marker.isDirectory()) && !(write && await entry(path.join(rho, 'db'))),
    'unavailable', 'Open this Notebook with its project record store. Keep the original project files together.');
}

export function indexStorage(records?: ProjectRecords): Storage {
  if (records) {
    const index = new KernelRecordIndex(records);
    return {
      collect: false, // The project store owns retention of referenced pages.
      async read() { return index.read(); },
      async save(_folder, snapshot, _counts, _keep, verify) {
        await verify?.();
        await index.save(JSON.parse(snapshot));
      },
    };
  }
  const file = new VersionedJsonIndex<Counter>('notebookGeneration', ['cells', 'receipts', 'retired', 'pages'],
    'Notebook history does not match its commit record. Preserve the files and restore the matching backup before continuing.');
  return {
    collect: true,
    async read(folder, retry) {
      await requireStandalone(folder);
      return file.read(folder, retry);
    },
    beforePages: folder => requireStandalone(folder, true),
    save: file.save.bind(file),
  };
}
