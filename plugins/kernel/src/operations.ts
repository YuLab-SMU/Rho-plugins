import { objectSchema as obj, timelineContract } from '@rho-workspace/plugin-contracts';
import { cellId, cellSchema, changeId, checkpointId, checkpointSchema, filterInput, notebookId, completeStates, completionSchema, copySchema, inspectStates, language, objectSchema, placeCheckSchema, placeId, placeInput, placeRef, placesSchema, resourcesSchema, remoteEntrySchema, server, serverSkillTextSchema, serversSchema, sessionId, sessionSchema, sortInput } from './contract.js';

// Owner business contracts. Application project/authentication fields are separate.
export const operationContracts = {
  // place names where a session that is not live yet starts ("local" is this machine); a cell
  // naming another place than the live session's is refused. expectedPlaceAt pins a named
  // server to the revision read from kernel.places. interpreter names the program a
  // session on this machine starts with, in a folder of the project (.venv/bin/python); the
  // project keeps it for the language's later sessions. A cell naming another program than the
  // live session's is refused. replaces names an ended cell of the same notebook and language:
  // a notebook shows the new cell in its place within the same session. In a new session it
  // stands at its actual time. The earlier cell always stays in the record.
  'kernel.run': {
    inputSchema: obj({ keepOutput: { type: 'boolean' }, language, code: { type: 'string', minLength: 1, maxLength: 65536 }, purpose: { type: 'string', maxLength: 200 }, notebook: notebookId, replaces: cellId, changeId, waitMs: { type: 'integer', minimum: 0, maximum: 600000 }, place: placeRef, expectedPlaceAt: { type: 'string', minLength: 1, maxLength: 64 }, interpreter: { type: 'string', minLength: 1, maxLength: 1024 }, restore: { type: 'boolean' } }, ['language', 'code', 'changeId']),
    outputSchema: obj({ cell: cellSchema, session: sessionSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  'kernel.read': {
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 500 }, cellId }, []),
    outputSchema: obj({ sessions: { type: 'array', items: sessionSchema }, cells: { type: 'array', items: cellSchema }, omitted: { type: 'integer', minimum: 0 }, checkpoints: { type: 'array', items: checkpointSchema } }, ['sessions', 'cells', 'omitted']),
    requires: [] as string[], effect: 'read' as const,
  },
  // Who ran each cell and when, for a timeline: the newest first, without code or output.
  'kernel.events': { ...timelineContract },
  'kernel.plot': {
    inputSchema: obj({ cellId, plot: { type: 'integer', minimum: 1, maximum: 64 } }),
    outputSchema: obj({ mediaType: { const: 'image/png' }, data: { type: 'string' }, width: { type: 'integer' }, height: { type: 'integer' } }),
    requires: [] as string[], effect: 'read' as const,
  },
  // Reads one value without changing it. It never starts a session and waits for no cell. While
  // a cell runs, a local R session on Unix answers from a copy of itself made when that cell
  // started: runningCell is then that cell's number and afterCell the one before it. Any other
  // session can offer a summary or cached preview with snapshot set. path names parts by their index among the
  // parts a reading listed; offset, limit and sort choose the page of rows, elements or parts.
  // picture asks for what an R value draws when it is printed, as a PNG beside its description.
  'kernel.inspect': {
    inputSchema: obj({ language, notebook: notebookId, name: { type: 'string', minLength: 1, maxLength: 256 }, path: { type: 'array', items: { type: 'integer', minimum: 0 }, maxItems: 16 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, sort: sortInput, filter: filterInput, picture: { type: 'boolean' }, snapshot: { type: 'boolean' } }, ['language', 'name']),
    outputSchema: obj({ state: { enum: [...inspectStates] }, sessionId: { anyOf: [sessionId, { type: 'null' }] }, afterCell: { type: 'integer', minimum: 0 }, runningCell: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] }, readAt: { type: 'string', minLength: 1 }, problem: { anyOf: [{ type: 'string' }, { type: 'null' }] }, object: { anyOf: [objectSchema, { type: 'null' }] } }),
    requires: [] as string[], effect: 'read' as const,
  },
  // The names that may follow a line being typed, as the live session completes them: its values
  // and the names of its packages, the parts of a value after $ or a dot, a table's columns in
  // quotes, a call's arguments, files. line is the line up to the cursor; from is where the name
  // being completed starts in it. A value named before $ or a dot is read; a call is never run. It
  // starts no session and waits for no cell. At most the plugin's limit of names is given, with
  // how many more there are.
  'kernel.complete': {
    inputSchema: obj({ language, notebook: notebookId, line: { type: 'string', maxLength: 4096 } }, ['language', 'line']),
    outputSchema: obj({ state: { enum: [...completeStates] }, sessionId: { anyOf: [sessionId, { type: 'null' }] }, from: { type: 'integer', minimum: 0 }, items: { type: 'array', items: completionSchema }, omitted: { type: 'integer', minimum: 0 }, problem: { anyOf: [{ type: 'string' }, { type: 'null' }] } }),
    requires: [] as string[], effect: 'read' as const,
  },
  // Each names what it acts on, so a repeated request never reaches a later cell or session.
  'kernel.interrupt': {
    inputSchema: obj({ cellId }),
    outputSchema: obj({ cell: cellSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  // Starts a notebook's session of the language without a cell (the project's notebook when none
  // is named); a live one is returned as it is. restore (default true when an active checkpoint
  // exists) loads the saved checkpoint; false starts a clean session.
  'kernel.start': {
    inputSchema: obj({ language, notebook: notebookId, place: placeRef, restore: { type: 'boolean' } }, ['language']),
    outputSchema: obj({ session: sessionSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  'kernel.stop': {
    inputSchema: obj({ sessionId, save: { type: 'boolean' } }, ['sessionId']),
    outputSchema: obj({ session: sessionSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  // Saves an explicit checkpoint of an idle session's variables (or discards the saved
  // checkpoint for that notebook and language when discard is true).
  'kernel.checkpoint': {
    inputSchema: obj({ language, notebook: notebookId, place: placeRef, purpose: { type: 'string', maxLength: 200 }, changeId, discard: { type: 'boolean' }, forkTo: notebookId, fromCheckpointId: checkpointId }, ['language']),
    outputSchema: obj({ checkpoint: { anyOf: [checkpointSchema, { type: 'null' }] } }),
    requires: [] as string[], effect: 'native' as const,
  },
  'kernel.places': {
    inputSchema: obj({}, []),
    outputSchema: placesSchema,
    requires: [] as string[], effect: 'read' as const,
  },
  // Names a place (or renames, moves or changes its setup), removes one, or chooses where each
  // language's next session starts. Passing force: true alongside remove detaches any live
  // sessions and drops orphaned checkpoints bound to an unreachable environment.
  'kernel.place.set': {
    inputSchema: { ...obj({ place: placeInput, remove: placeId, force: { type: 'boolean' }, use: obj({ r: placeRef, python: placeRef }, []) }, []), minProperties: 1 },
    outputSchema: placesSchema,
    requires: [] as string[], effect: 'metadata' as const,
  },
  'kernel.place.check': {
    inputSchema: obj({ placeId }),
    outputSchema: obj({ placeId, check: placeCheckSchema }),
    requires: [] as string[], effect: 'native' as const,
  },
  'kernel.session.resources': {
    inputSchema: obj({ sessionId }),
    outputSchema: resourcesSchema,
    requires: [] as string[], effect: 'native' as const,
  },
  'kernel.place.connection': {
    inputSchema: obj({ placeId, at: { type: 'string', minLength: 1 }, connected: { type: 'boolean' } }),
    outputSchema: obj({ connected: { type: 'boolean' } }),
    requires: [] as string[], effect: 'native' as const,
  },
  // path is a folder within the place's folder ("" for the folder itself).
  'kernel.place.list': {
    inputSchema: obj({ placeId, path: { type: 'string', maxLength: 1024 } }, ['placeId']),
    outputSchema: obj({ placeId, path: { type: 'string' }, readAt: { type: 'string', minLength: 1 }, folder: { type: 'string' }, entries: { type: 'array', items: remoteEntrySchema }, omitted: { type: 'integer', minimum: 0 }, cut: { type: 'boolean' } }),
    requires: [] as string[], effect: 'read' as const,
  },
  'kernel.place.copy': {
    inputSchema: obj({ placeId, path: { type: 'string', minLength: 1, maxLength: 1024 } }),
    outputSchema: obj({ copy: copySchema }),
    requires: [] as string[], effect: 'file' as const,
  },
  // The servers Hoploom manages and the skills bound to each, read from its registry now; no
  // server is connected to.
  'kernel.servers': {
    inputSchema: obj({}, []),
    outputSchema: serversSchema,
    requires: [] as string[], effect: 'read' as const,
  },
  // One skill bound to a server, as its file reads now. A server whose skills Hoploom cannot
  // all resolve gives none: its guidance is not taken in part.
  'kernel.server.skill': {
    inputSchema: obj({ server, name: { type: 'string', minLength: 1, maxLength: 128 } }),
    outputSchema: serverSkillTextSchema,
    requires: [] as string[], effect: 'read' as const,
  },
};
