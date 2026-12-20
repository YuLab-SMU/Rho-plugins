import type { CellRecord, SessionRecord } from './index.js';

// The R figure extension also wrote this diagnostic into older cells. Only the exact
// diagnostic and known CRAN dependencies can offer an install. Other text stays text.
const cran = new Set(['svglite', 'gridGraphics', 'xml2', 'jsonlite', 'ggplot2']);
export function plotPackages(language: string, problem: string): string[] {
  if (language !== 'r') return [];
  const match = /^Install ([a-zA-Z0-9]+(?:, [a-zA-Z0-9]+)*) in this session's library to make plots like this one selectable\.$/.exec(problem);
  const names = match?.[1]?.split(', ') ?? [];
  return names.every(p => cran.has(p)) ? [...new Set(names)].sort() : [];
}

// An ordinary recorded R cell. Install only in the personal library, keep helpers
// out of the workspace and check loadability even if install.packages only warned.
export function plotInstallCode(packages: string[], pid: number) {
  if (!packages.length || !packages.every(p => cran.has(p)) || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid R plot installation target.');
  return `base::local({
  if (Sys.getpid() != ${pid}) stop("The original R process has ended.")
  packages <- c(${packages.map(p => JSON.stringify(p)).join(', ')})
  user <- Sys.getenv("R_LIBS_USER")
  if (!nzchar(user)) stop("Set R_LIBS_USER to a personal R library first.")
  lib <- path.expand(strsplit(user, .Platform$path.sep, fixed = TRUE)[[1L]][1L])
  if (!dir.exists(lib)) dir.create(lib, recursive = TRUE, showWarnings = FALSE)
  if (!dir.exists(lib) || file.access(lib, 2L) != 0L) stop("Cannot write to the personal R library at ", lib)
  .libPaths(c(lib, .libPaths()))
  needed <- packages[!vapply(packages, requireNamespace, TRUE, quietly = TRUE)]
  if (length(needed)) utils::install.packages(needed, lib = lib, repos = "https://cloud.r-project.org", Ncpus = 1L)
  for (pkg in packages) loadNamespace(pkg)
  message("Ready: ", paste(packages, collapse = ", "), ". Run the plotting command again.")
}, envir = base::new.env(parent = base::baseenv()))`;
}

// An install belongs to one process and set of dependencies. Reopening a view,
// double-clicking, or losing the response must not create a second installation.
export function plotInstallRequest(session: SessionRecord, packages: string[], cells: CellRecord[]) {
  if (session.language !== 'r' || !session.pid || session.state === 'ended') return null;
  const code = plotInstallCode(packages, session.pid);
  const prefix = `plot-install-${session.sessionId}-${packages.join('-')}-`;
  const last = cells.findLast(c => c.by === 'browser:local' && c.sessionId === session.sessionId && c.changeId.startsWith(prefix) && c.code === code);
  return {
    last,
    input: {
      language: 'r', code, purpose: `Install ${packages.join(', ')} for interactive R plots`,
      changeId: prefix + (last?.cellId ?? 'first'), place: session.place?.placeId ?? 'local',
      ...(session.notebook ? { notebook: session.notebook } : {}),
    },
  };
}
