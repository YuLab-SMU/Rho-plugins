import * as fs from 'node:fs/promises';

// Makes a rename or a new name in a directory durable. Windows refuses to flush a
// directory (EPERM); NTFS journals the change itself.
export async function syncDirectory(directory: string) {
  if (process.platform === 'win32') return;
  const d = await fs.open(directory, 'r');
  try { await d.sync(); } finally { await d.close(); }
}
export async function stageFile(file: string, bytes: string | Uint8Array, beforeSync?: Promise<void>) {
  const h = await fs.open(file, 'wx', 0o600);
  try {
    await h.writeFile(bytes);
    if (beforeSync) await beforeSync;
    await h.sync();
  } finally { await h.close(); }
}
