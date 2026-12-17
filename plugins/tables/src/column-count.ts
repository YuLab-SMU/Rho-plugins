// An observation of the literal contents of a delimited file. It does not
// declare a typed table, coerce missing values or interpret a scientific field.
import { parse } from 'csv-parse/browser/esm/sync';

export const countLimits = { bytes: 1024 * 1024, rows: 100_000 };

export function countColumn(bytes: Uint8Array, delimiter: ',' | '\t', field: string, value: string) {
  if (bytes.length > countLimits.bytes) return { state: 'limited' } as const;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const records: string[][] = parse(text, {
      delimiter, bom: true, skip_empty_lines: true, to: countLimits.rows + 2
    });
    if (records.length > countLimits.rows + 1) return { state: 'limited' } as const;
    const [header] = records;
    if (!header || !field || !header.includes(field)) return { state: 'absent' } as const;
    const index = header.indexOf(field);
    if (index !== header.lastIndexOf(field)) return { state: 'ambiguous' } as const;
    let matching = 0;
    const exceptions: { record: number; value: string }[] = [];
    for (let i = 1; i < records.length; i++) {
      const actual = records[i]![index]!;
      if (actual === value) matching++;
      else if (exceptions.length < 3) exceptions.push({ record: i, value: actual });
    }
    return { state: 'counted', rows: records.length - 1, matching, exceptions } as const;
  } catch {
    return { state: 'invalid' } as const;
  }
}
