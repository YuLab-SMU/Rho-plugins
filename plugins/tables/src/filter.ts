export type TableColumn = { name: string; type: 'string' | 'number' | 'boolean' };
export type TableFilter = { column: string; op: 'eq' | 'contains' | 'lt' | 'gt' | 'isNull'; value?: string | number | boolean | null };

// File pages compare typed values exactly. Figures can display a numeric mark
// and a string label for the same value. Keep that coercion local to equality.
export function rowFilter(filter: TableFilter, source: 'file' | 'figure'): (row: Record<string, unknown>) => boolean {
  const { column, value, op } = filter;
  switch (op) {
    case 'isNull': return row => row[column] == null || row[column] === '';
    case 'contains': {
      const needle = String(value ?? '').toLowerCase();
      return row => {
        const cell = row[column];
        return typeof cell === 'string' && cell.toLowerCase().includes(needle);
      };
    }
    case 'eq': return row => {
      const cell = row[column];
      if (source === 'file') return cell === value;
      return cell != null && (cell === value || String(cell) === String(value));
    };
    case 'lt':
    case 'gt': {
      const target = Number(value);
      return row => {
        const cell = row[column];
        if (cell == null || cell === '') return false;
        const n = Number(cell);
        return Number.isFinite(n) && Number.isFinite(target) && (op === 'lt' ? n < target : n > target);
      };
    }
    default: return () => false;
  }
}
