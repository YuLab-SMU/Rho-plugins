import * as fs from 'node:fs/promises';
import path from 'node:path';

// The Windows bin/Rscript.exe launcher exits on Ctrl+Break while the R
// interpreter handles it as an interrupt. Use the interpreter in this same
// installation so that the process owning the streams survives the break.
export async function windowsRscript(program: string) {
  if (process.platform !== 'win32' || process.arch !== 'x64') return program;
  const candidates = /^Rscript(?:\.exe)?$/i.test(program)
    ? (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'Rscript.exe'))
    : [program];
  for (const candidate of candidates) {
    const launcher = await fs.lstat(candidate).catch(() => null);
    if (!launcher) continue;
    // Respect the first match, including custom launchers and links.
    const bin = path.dirname(candidate);
    if (!launcher.isFile() || !path.isAbsolute(candidate) || path.basename(bin).toLowerCase() !== 'bin' ||
        path.basename(candidate).toLowerCase() !== 'rscript.exe') return program;
    const arch = path.join(bin, 'x64'), direct = path.join(arch, 'Rscript.exe');
    try {
      if ((await fs.lstat(arch)).isDirectory() && (await fs.lstat(path.join(arch, 'R.dll'))).isFile() &&
          (await fs.lstat(direct)).isFile()) return direct;
    } catch { /* A different installation layout keeps its original launcher. */ }
    return program;
  }
  return program;
}
