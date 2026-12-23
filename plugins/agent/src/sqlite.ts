let sqlite: typeof import('node:sqlite') | undefined;

// Node 22 emits this one warning synchronously at first load. Hooks must
// keep stderr clean. Never mute warnings during a query or across an await.
export function nodeSqlite(): typeof import('node:sqlite') {
  if (sqlite) return sqlite;
  const emit = process.emitWarning;
  try {
    if (process.versions.node.startsWith('22.')) {
      process.emitWarning = function (...args: unknown[]) {
        if (args[0] === 'SQLite is an experimental feature and might change at any time'
            && args[1] === 'ExperimentalWarning') return;
        Reflect.apply(emit, process, args);
      } as typeof emit;
    }
    const module = process.getBuiltinModule('node:sqlite');
    if (!module) throw Error('This Node build does not include SQLite.');
    return sqlite = module as typeof import('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
}
