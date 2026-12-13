// Lightweight, side-effect-free browser helpers for the Kernel plugin.
// Kept separate from `./ui` (which calls `ensureStyles()` and pulls in Notebook/Flow/Servers panes)
// so the application shell's initial bundle stays small while full panes load on demand.
export { savedForm, saveForm } from './ui-notebook-form.js';
export { askCell, askPlot, showNotebook } from './ui-notebook-target.js';
export { notebookName } from './ui-notebook-pick.js';
export { NotebookWorkSection, useNotebookWork, notebookWorkLimits, type NotebookWork } from './ui-notebook-work.js';
export { useLiveValues, liveValueLimits, type LiveSession, type LiveValues, type ValueLanguage } from './ui-values.js';
export type { NotebookForm, NotebookNames, Prepared } from './ui-notebook.js';
export type { SessionScope } from './session-scope.js';
