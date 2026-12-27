import { objectSchema as obj, timelineContract } from '@rho-workspace/plugin-contracts';
import { changeId, commandId, commandScreenSchema, recordSchema, terminalCommandSchema, terminalId, terminalSchema, terminalSize } from './contract.js';

// Owner business contracts. Application project/authentication fields are separate.
export const operationContracts = {
  'console.run': {
    inputSchema: obj({ command: { type: 'string', minLength: 1, maxLength: 4096 }, cwd: { type: 'string', maxLength: 1024 }, changeId }, ['command', 'changeId']),
    outputSchema: obj({ command: recordSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  'console.list': {
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 200 } }, []),
    outputSchema: obj({ commands: { type: 'array', items: recordSchema }, omitted: { type: 'integer', minimum: 0 } }),
    requires: [] as string[], effect: 'read' as const,
  },
  // Who ran each command and when, for a timeline: the newest first, without output.
  'console.events': { ...timelineContract },
  'console.output': {
    inputSchema: obj({ commandId, offset: { type: 'integer', minimum: 0 }, maxBytes: { type: 'integer', minimum: 1, maximum: 65536 } }, ['commandId']),
    outputSchema: obj({ text: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, nextOffset: { type: 'integer', minimum: 0 }, more: { type: 'boolean' }, kept: { type: 'integer', minimum: 0 }, running: { type: 'boolean' } }),
    requires: [] as string[], effect: 'read' as const,
  },
  'console.stop': {
    inputSchema: obj({ commandId, changeId }),
    outputSchema: obj({ command: recordSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  // A shell on a pseudo-terminal, in the project folder or on a remote host, which the person and
  // an Agent may both use. Reading its raw output and sizing it are the page's that draws it.
  'console.terminal.open': {
    inputSchema: obj({
      ...terminalSize,
      cwd: { type: 'string', maxLength: 1024 },
      placeId: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
      host: { type: 'string', minLength: 1, maxLength: 200 },
      via: { enum: ['hoploom', 'serverctl', 'ssh'] },
      label: { type: 'string', minLength: 1, maxLength: 80 },
    }, ['cols', 'rows']),
    outputSchema: obj({ terminal: terminalSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  'console.terminal.list': {
    inputSchema: obj({}, []),
    outputSchema: obj({ terminals: { type: 'array', items: terminalSchema } }),
    requires: [] as string[], effect: 'read' as const,
  },
  // Output after an offset, as base64 of the bytes printed; with nothing new it waits up to
  // waitMs. `dropped` counts bytes asked for that are no longer kept.
  'console.terminal.read': {
    inputSchema: obj({ terminalId, after: { type: 'integer', minimum: 0 }, waitMs: { type: 'integer', minimum: 0, maximum: 25000 }, maxBytes: { type: 'integer', minimum: 1, maximum: 262144 } }, ['terminalId']),
    outputSchema: obj({ data: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, nextOffset: { type: 'integer', minimum: 0 }, dropped: { type: 'integer', minimum: 0 }, more: { type: 'boolean' }, terminal: terminalSchema }),
    requires: [] as string[], effect: 'read' as const,
  },
  // Typed input; offset is the bytes printed when it was sent, to wait for what comes after it.
  'console.terminal.write': {
    inputSchema: obj({ terminalId, data: { type: 'string', minLength: 1, maxLength: 65536 } }),
    outputSchema: obj({ terminalId, bytes: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 } }),
    requires: [] as string[], effect: 'native' as const,
  },
  // What a terminal shows now as text: its last lines (the screen and those above it), the cursor
  // on the screen and whether a full-screen program has it. Given after (an offset), it first
  // waits up to waitMs for output past it to come and stop.
  'console.terminal.screen': {
    inputSchema: obj({ terminalId, after: { type: 'integer', minimum: 0 }, waitMs: { type: 'integer', minimum: 0, maximum: 25000 }, lines: { type: 'integer', minimum: 1, maximum: 500 } }, ['terminalId']),
    outputSchema: obj({ lines: { type: 'array', items: { type: 'string' } }, omitted: { type: 'integer', minimum: 0 }, cursor: obj({ row: { type: 'integer', minimum: 0 }, col: { type: 'integer', minimum: 0 } }), fullScreen: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 }, quiet: { type: 'boolean' }, terminal: terminalSchema }),
    requires: [] as string[], effect: 'read' as const,
  },
  // The commands run in the project's terminals, the newest first from `offset`, each with who typed it.
  'console.terminal.commands': {
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 200 }, offset: { type: 'integer', minimum: 0 } }, []),
    outputSchema: obj({ commands: { type: 'array', items: terminalCommandSchema }, omitted: { type: 'integer', minimum: 0 } }),
    requires: [] as string[], effect: 'read' as const,
  },
  // All a terminal command printed that is kept, from a character offset: its start, a gap where
  // the middle was not kept, its end; and the full screens it drew.
  'console.terminal.output': {
    inputSchema: obj({ commandId: { type: 'string', pattern: '^tc-[a-f0-9]{16}$' }, offset: { type: 'integer', minimum: 0 }, maxChars: { type: 'integer', minimum: 1, maximum: 65536 } }, ['commandId']),
    outputSchema: obj({ commandId: { type: 'string' }, text: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, nextOffset: { type: 'integer', minimum: 0 }, more: { type: 'boolean' }, total: { type: 'integer', minimum: 0 },
      gap: { anyOf: [obj({ at: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } }), { type: 'null' }] }, screens: { type: 'array', items: commandScreenSchema }, problem: { anyOf: [{ type: 'string' }, { type: 'null' }] } }),
    requires: [] as string[], effect: 'read' as const,
  },
  'console.terminal.resize': {
    inputSchema: obj({ terminalId, ...terminalSize }),
    outputSchema: obj({ terminal: terminalSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  'console.terminal.close': {
    inputSchema: obj({ terminalId }),
    outputSchema: obj({ terminal: terminalSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
};
