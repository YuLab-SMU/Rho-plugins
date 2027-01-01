import { objectSchema as obj, text } from '@rho-workspace/plugin-contracts';

// A live session and the cells run in it, as this process observed them. How a cell ended is
// what the session reported: its output, an error, an interrupt, or unknown when Rho was not
// there to see the end. Nothing here says what a result means or whether it is right.
export const languages = ['r', 'python'] as const;
export const changeId = { type: 'string', pattern: '^[A-Za-z0-9._:@-]{1,128}$' };
export const cellId = { type: 'string', pattern: '^k-[a-f0-9]{16}$' };
// A notebook's identity: what its view keeps and its cells carry. The page that shows it names it.
export const notebookPattern = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$';
export const notebookId = { type: 'string', pattern: notebookPattern };
export const sessionId = { type: 'string', pattern: '^s-[a-f0-9]{16}$' };
export const checkpointId = { type: 'string', pattern: '^ckpt-[a-f0-9]{16}$' };
export const language = { enum: [...languages] };
const time = { type: 'string', minLength: 1 };
const maybe = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
// Who asked for an interrupt or a stop, and when.
export const askedSchema = obj({ by: text, at: time });
export const sessionStates = ['starting', 'idle', 'busy', 'ended'] as const;
export const cellStates = ['queued', 'running', 'done', 'error', 'interrupted', 'not-run', 'unknown'] as const;
export const variableSchema = obj({ name: text, type: { type: 'string' }, size: { type: 'string' }, bytes: { type: 'number', minimum: 0 }, summary: { type: 'string' } });
export const skippedReasons = ['exceeds-budget', 'external-handle', 'unserializable'] as const;
export const skippedVariableSchema = obj({
  name: text, type: { type: 'string' }, size: { type: 'string' }, bytes: { type: 'number', minimum: 0 }, summary: { type: 'string' },
  reason: { enum: [...skippedReasons] }, problem: { type: 'string' },
});

export const placeIdPattern = '^(?!local$)[a-z][a-z0-9-]{0,31}$';
// An ssh destination as ssh takes it: a Host from the person's config, user@host or
// ssh://user@host:port. It never starts with "-", so it cannot be read as an option.
export const destinationPattern = '^[A-Za-z0-9_.%+@:\\[\\]/][A-Za-z0-9_.%+@:\\[\\]/-]{0,254}$';
// The folder on the server: an absolute path, or one in the account's home (~/...).
export const folderPattern = '^(~|~/[^\\n\\u0000]*|/[^\\n\\u0000]*)$';
// A server's name in Hoploom, spelled as Hoploom allows its aliases.
export const serverPattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$';
// How a place's server is reached: with ssh, as the person's ssh setup reaches it, or through
// Hoploom, which holds the login of a server the person manages with it.
export const vias = ['ssh', 'hoploom', 'serverctl'] as const;

// Where sessions run: this machine ("local") or a named place, a folder on a server reached as the
// person reaches it.
export const placeId = { type: 'string', pattern: placeIdPattern };
export const server = { type: 'string', pattern: serverPattern };
export const placeRef = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' };
const destination = { type: 'string', pattern: destinationPattern }, folder = { type: 'string', pattern: folderPattern, maxLength: 1024 };
// What one connection to the place observed, and when; null where it was not seen.
export const placeCheckSchema = obj({
  hasSlurm: { type: 'boolean' }, at: time, by: text, ok: { type: 'boolean' }, ms: { type: 'integer', minimum: 0 }, system: maybe({ type: 'string' }), host: maybe({ type: 'string' }), folder: maybe({ type: 'string' }),
  r: maybe({ type: 'string' }), jsonlite: maybe({ type: 'boolean' }), python: maybe({ type: 'string' }), matplotlib: maybe({ type: 'boolean' }), problem: maybe({ type: 'string' }),
}, ['at', 'by', 'ok', 'ms', 'system', 'host', 'folder', 'r', 'jsonlite', 'python', 'matplotlib', 'problem']);
const slurm = obj({
  partition: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$' },
  cpus: { type: 'integer', minimum: 1, maximum: 1024 },
  memoryMiB: { type: 'integer', minimum: 1, maximum: 16777216 },
  minutes: { type: 'integer', minimum: 1, maximum: 525600 },
});
// setup: shell lines run in the folder before a session starts there (module load, conda activate).
// via Hoploom: destination is the server's name there. A place named without via is reached
// through Hoploom when Hoploom manages a server of that name, and with ssh otherwise.
export const placeSchema = obj({ placeId, label: text, via: { enum: [...vias] }, destination, folder, setup: { type: 'string', maxLength: 4096 }, by: text, at: time, check: maybe(placeCheckSchema), lastHeartbeatAt: maybe(time), slurm }, ['placeId', 'label', 'via', 'destination', 'folder', 'setup', 'by', 'at', 'check']);
export const placeInput = obj({ placeId, label: { type: 'string', maxLength: 80 }, via: { enum: [...vias] }, destination, folder, setup: { type: 'string', maxLength: 4096 }, slurm: maybe(slurm) }, ['placeId', 'destination', 'folder']);
// A file copied from a place into the project, with the size, time and digest it had there.
export const copySchema = obj({ placeId, path: text, to: text, bytes: { type: 'integer', minimum: 0 }, modifiedAt: maybe(time), sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, copiedAt: time, by: text });
export const placesSchema = obj({ places: { type: 'array', items: placeSchema }, use: obj({ r: placeRef, python: placeRef }), copies: { type: 'array', items: copySchema } });
// The servers the person manages with Hoploom, as its registry has them, and the skills bound
// to each: what working on that server takes, written for whoever works there. status is
// Hoploom's (ready, missing, invalid, name_mismatch); problem says why one is not ready.
// A server Skill can change under its server owner, so Rho observes it as mutable and exposes
// the server alias as owner. The list and read routes stay explicit instead of looking like an
// application or project Skill.
const serverSkillIdentity = {
  kind: { const: 'server' }, owner: text, mutable: { const: true }, source: text,
  access: obj({ list: { type: 'array', items: text, maxItems: 1 }, read: { type: 'array', items: text, maxItems: 1 } }, ['list', 'read']),
};
export const serverSkillSchema = obj({ ...serverSkillIdentity, name: text, description: { type: 'string' }, path: text, status: text, problem: maybe({ type: 'string' }) });
export const serversSchema = obj({
  tool: obj({ program: text, version: text, ok: { type: 'boolean' }, problem: maybe({ type: 'string' }) }, ['program', 'ok', 'problem']),
  servers: { type: 'array', items: obj({ server, system: maybe({ type: 'string' }), tags: { type: 'array', items: { type: 'string' } }, skills: { type: 'array', items: serverSkillSchema } }) },
  readAt: time,
});
export const serverSkillTextSchema = obj({ ...serverSkillIdentity, server, name: text, description: { type: 'string' }, path: text, text: { type: 'string' }, bytes: { type: 'integer', minimum: 0 }, readAt: time });
export const remoteEntrySchema = obj({ name: text, kind: { enum: ['folder', 'file', 'link', 'other'] }, bytes: { type: 'number', minimum: 0 }, modifiedAt: maybe(time) });
// The session's place as it was named when the session started, with the folder it ran in.
const sessionPlaceSchema = obj({ placeId, label: text, destination, folder: text, slurm }, ['placeId', 'label', 'destination', 'folder']);

export const restoredFromSchema = obj({
  checkpointId, sessionId, afterCellId: maybe(cellId), afterCellNumber: { type: 'integer', minimum: 0 },
  restoredAt: time, count: { type: 'integer', minimum: 0 }, skippedCount: { type: 'integer', minimum: 0 },
  missingPackages: { type: 'array', items: { type: 'string' } },
}, ['checkpointId', 'sessionId', 'afterCellId', 'afterCellNumber', 'restoredAt', 'count', 'skippedCount']);

export const checkpointSchema = obj({
  forkedFrom: obj({ notebook: maybe(notebookId), checkpointId }, ['notebook']),
  via: { enum: [...vias] },
  checkpointId, sessionId, language, notebook: notebookId, place: maybe(sessionPlaceSchema),
  createdAt: time, by: text, purpose: maybe({ type: 'string' }), changeId: maybe(changeId),
  autoRestore: { type: 'boolean' }, afterCellId: maybe(cellId), afterCellNumber: { type: 'integer', minimum: 0 },
  bytes: { type: 'number', minimum: 0 }, packages: { type: 'array', items: { type: 'string' } },
  variables: { type: 'array', items: variableSchema }, variablesOmitted: { type: 'integer', minimum: 0 },
  skipped: { type: 'array', items: skippedVariableSchema },
}, ['checkpointId', 'sessionId', 'language', 'place', 'createdAt', 'by', 'purpose', 'changeId', 'autoRestore', 'afterCellId', 'afterCellNumber', 'bytes', 'packages', 'variables', 'variablesOmitted', 'skipped']);

export const slurmStates = ['unknown', 'not-detected', 'unverified', 'job'] as const;
export const resourceFields = {
  nodeState: text, controller: text, nodeCpuAlloc: text, nodeCpuTotal: text, nodeMemAlloc: text, nodeMemTotal: text, nodeLoad: text,
  jobId: text, jobState: text, partition: text, nodes: text, requested: text, allocated: text, tres: text, jobCpus: text,
  elapsed: text, timeLimit: text, steps: text,
};
const measure = { type: 'number', minimum: 0 };
export const resourcesSchema = obj({
  sessionId, host: text, pid: { type: 'integer', minimum: 2 }, at: time, via: { enum: ['ssh', 'hoploom'] },
  cpuPercent: measure, cpuSeconds: measure, rssBytes: measure, threads: measure, slurm: { enum: [...slurmStates] }, ...resourceFields,
}, ['sessionId', 'host', 'pid', 'at', 'via', 'slurm']);

export const slurmSaveStates = ['scheduled', 'waiting', 'saving', 'saved', 'empty', 'failed', 'missed'] as const;
export const sessionSchema = obj({
  sessionId, language, state: { enum: [...sessionStates] }, version: maybe({ type: 'string' }), pid: maybe({ type: 'integer' }),
  startedAt: time, startedBy: text, endedAt: maybe(time),
  // Why it ended: stopped by someone, its process exited, the connection to its server was lost
  // (its process there was not seen to end), or Rho closed while it ran.
  ending: maybe({ enum: ['stopped', 'exited', 'disconnected', 'rho-closed', 'not-started'] }), stop: maybe(askedSchema), problem: maybe({ type: 'string' }),
  // The session's variables after its last cell, as the session listed them.
  variables: { type: 'array', items: variableSchema }, variablesOmitted: { type: 'integer', minimum: 0 }, variablesAt: maybe(time),
  cells: { type: 'integer', minimum: 0 },
  // Where it ran (null: this machine) and the machine's own name. Sessions recorded before have neither.
  place: maybe(sessionPlaceSchema), host: maybe({ type: 'string' }), jobId: text, loginHost: text,
  slurmTime: obj({ endAt: time, saveAt: time, source: { enum: ['scheduler', 'request'] }, status: { enum: [...slurmSaveStates] } }),
  // The program it ran, as the session reported it: relative to the project when it is in it
  // (.venv/bin/python). Sessions recorded before have none.
  program: maybe({ type: 'string' }),
  // The notebook whose session it is; none for the project's own notebook.
  notebook: notebookId,
  // The checkpoint saved from this session, and the checkpoint this session restored on start.
  checkpointId: maybe(checkpointId),
  restoredFrom: maybe(restoredFromSchema),
  lastHeartbeatAt: maybe(time),
}, ['sessionId', 'language', 'state', 'version', 'pid', 'startedAt', 'startedBy', 'endedAt', 'ending', 'stop', 'problem', 'variables', 'variablesOmitted', 'variablesAt', 'cells']);
// A described plot names what it drew: its describer, layers, marks and how many are bound to rows.
export const figureSummarySchema = obj({ describer: text, kind: { type: 'string' }, title: { type: 'string' }, layers: { type: 'integer', minimum: 0 }, marks: { type: 'integer', minimum: 0 }, bound: { type: 'integer', minimum: 0 }, geoms: { type: 'array', items: { type: 'string' } } }, ['describer', 'layers', 'marks', 'bound', 'geoms']);
export const outputSchema = obj({ offset: { type: 'integer', minimum: 0 }, kind: { enum: ['stdout', 'stderr', 'warning', 'error', 'plot'] }, text: { type: 'string' }, plot: { type: 'integer', minimum: 1 }, width: { type: 'integer' }, height: { type: 'integer' }, figure: figureSummarySchema, figureProblem: { type: 'string' } }, ['kind']);
// A page the cell saved to a project file (ggsave) that an extension described: the file as the
// cell left it, and the figure's summary or why it has none.
export const savedFigureSchema = obj({ page: { type: 'integer', minimum: 1 }, pages: { type: 'integer', minimum: 1 }, number: { type: 'integer', minimum: 1 }, path: text, bytes: { type: 'integer', minimum: 0 }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, figure: figureSummarySchema, figureProblem: { type: 'string' } }, ['number', 'path', 'bytes', 'sha256']);
export const cellSchema = obj({
  cellId, changeId, by: text, sessionId, language, placeId, code: { type: 'string' }, purpose: maybe({ type: 'string' }),
  // The notebook it was run in, by that notebook's identity, whose session of its language ran it.
  // A cell run in the project's own notebook, and every cell recorded before notebooks had
  // identities, has none.
  notebook: notebookId,
  queuedAt: time, startedAt: maybe(time), endedAt: maybe(time), state: { enum: [...cellStates] },
  // The order it ran in its session, counting from 1.
  number: { type: 'integer', minimum: 1 },
  outputs: { type: 'array', items: outputSchema },
  // UTF-8 offsets in the ordered text streams. Plots have no text offset.
  outputRetention: { enum: ['extended', 'capacity'] },
  outputRange: obj({ headBytes: { type: 'integer', minimum: 0 }, tailStart: { type: 'integer', minimum: 0 }, tailBytes: { type: 'integer', minimum: 0 } }),
  bytes: { type: 'integer', minimum: 0 }, kept: { type: 'integer', minimum: 0 }, cut: { type: 'boolean' },
  interrupt: maybe(askedSchema), problem: maybe({ type: 'string' }),
  // The variables the session listed differently after the cell (new, or another type, size or
  // summary) or that its code assigned to, and those it no longer listed. Cells recorded before
  // this was kept have neither.
  defined: { type: 'array', items: text }, removed: { type: 'array', items: text },
  // The session's values the code read (names it mentions that the session held before it), and
  // the project files and folders (ending in /) its strings name, as read or written. Cells
  // recorded before have neither.
  used: { type: 'array', items: text }, files: { type: 'array', items: obj({ path: text, how: { enum: ['read', 'wrote'] } }, ['path', 'how']) },
  observedFiles: { type: 'array', items: obj({ path: text, how: { enum: ['read', 'wrote'] } }, ['path', 'how']) },
  // The program and version that ran it. Cells recorded before have neither.
  program: maybe({ type: 'string' }), version: maybe({ type: 'string' }),
  // Plots the code saved to project files, each kept as a figure of the file's bytes.
  saved: { type: 'array', items: savedFigureSchema },
  // The earlier cell this one was run in place of: a notebook shows it where that cell stood.
  // Both stay in the record.
  replaces: cellId,
}, ['cellId', 'changeId', 'by', 'sessionId', 'language', 'code', 'purpose', 'queuedAt', 'startedAt', 'endedAt', 'state', 'number', 'outputs', 'bytes', 'kept', 'cut', 'interrupt', 'problem']);

// One value of a live session as its session describes it: the kind of thing it is, short facts,
// and one page of its rows, its elements or its parts, each part with the code that reaches it.
// Pages and texts are cut at the plugin's limits and say how many there are in all.
export const objectKinds = ['table', 'model', 'vector', 'list', 'function', 'value', 'other'] as const;
export const filterOps = ['eq', 'contains', 'lt', 'gt', 'isNull'] as const;
const count = { type: 'integer', minimum: 0 };
const strings = { type: 'array', items: { type: 'string' } };
const columnSchema = obj({ name: { type: 'string' }, type: { type: 'string' }, numeric: { type: 'boolean' }, missing: count, summary: { type: 'string' }, values: strings });
const sortSchema = obj({ column: { type: 'integer', minimum: -1 }, descending: { type: 'boolean' } });
const filterSchema = obj({ column: { type: 'integer', minimum: -1 }, op: { enum: [...filterOps] }, value: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] } }, ['column', 'op']);
const tableSchema = obj({ rows: count, filtered: count, columnsTotal: count, offset: count, rowLabels: strings, columns: { type: 'array', items: columnSchema }, sort: maybe(sortSchema), sortRefused: maybe({ type: 'string' }), filter: maybe(filterSchema), filterRefused: maybe({ type: 'string' }) }, ['rows', 'columnsTotal', 'offset', 'rowLabels', 'columns']);
const valuesSchema = obj({ total: count, offset: count, items: { type: 'array', items: obj({ name: maybe({ type: 'string' }), value: { type: 'string' } }) } });
const childSchema = obj({ index: count, name: { type: 'string' }, type: { type: 'string' }, size: { type: 'string' }, summary: { type: 'string' }, expression: { type: 'string' } });
export const objectSchema = obj({
  name: text, expression: text, trail: { type: 'array', items: obj({ index: count, name: { type: 'string' } }) },
  kind: { enum: [...objectKinds] }, type: { type: 'string' }, size: { type: 'string' }, bytes: { type: 'number', minimum: 0 },
  facts: { type: 'array', items: obj({ label: { type: 'string' }, value: { type: 'string' } }) },
  table: tableSchema, values: valuesSchema, children: obj({ total: count, offset: count, items: { type: 'array', items: childSchema } }),
  text: obj({ label: { type: 'string' }, text: { type: 'string' }, cut: { type: 'boolean' } }),
  // What an R or Python plot value draws when inspected, as a PNG in base64, plus its interactive
  // figure summary (sha256 bound to a cached rho.figure/1 record) when described; or why left out.
  picture: obj({ data: { type: 'string' }, width: count, height: count }), pictureProblem: { type: 'string' },
  figure: obj({ sha256: text, describer: { type: 'string' }, marks: count, bound: count }, ['sha256']), figureProblem: { type: 'string' },
}, ['name', 'expression', 'trail', 'kind', 'type', 'size', 'bytes', 'facts']);
// shown: described; busy: a cell is running or waiting; none: no live session of that language;
// missing: no such value or part; timeout: reading it took too long and was stopped; failed: the
// session could not describe it; ended: the session ended while it was read.
export const inspectStates = ['shown', 'busy', 'none', 'missing', 'timeout', 'failed', 'ended'] as const;
// What a session offers after a line being typed. shown: the names it found; busy: a cell is
// running or waiting; none: no live session of that language; timeout: it took too long and was
// stopped; failed: the session could not complete the line; ended: the session ended meanwhile.
export const completeStates = ['shown', 'busy', 'none', 'timeout', 'failed', 'ended'] as const;
// What a name is, as far as the session says without reading it: one of its own values or
// functions, a part of a value, a call's argument, a keyword, a file, or a name of a package.
export const completionTypes = ['variable', 'function', 'property', 'argument', 'keyword', 'file', 'name'] as const;
export const completionSchema = obj({ label: text, type: { enum: [...completionTypes] } });
export const sortInput = sortSchema;
export const filterInput = filterSchema;
