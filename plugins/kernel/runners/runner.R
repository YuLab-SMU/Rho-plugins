# A live R session for Rho. It reads one JSON request per line on stdin. What the code prints
# goes to standard output as it is printed, as in the R console; messages, warnings, errors,
# plots and the end of a cell are answered on file descriptor 3. Each answer about a cell is
# preceded on standard output by a numbered mark, so the reader can put it in its place among
# the printed lines. Code runs in the global environment of this one process, top-level
# expression by top-level expression, and the first error stops the rest of the cell. An
# interrupt (SIGINT; on Windows a Ctrl+Break on the session's console) stops the cell that is
# running and leaves the session and its variables.
# The runner's own names live in a local environment, so the global one holds only what the
# code defines.
local({
if (!requireNamespace("jsonlite", quietly = TRUE)) {
  cat("The live R session needs the R package jsonlite. Install it with install.packages(\"jsonlite\").\n", file = stderr())
  quit(save = "no", status = 2)
}
setwd(commandArgs(trailingOnly = TRUE)[[1]])
# Node hands over descriptor 3 as a socket. macOS opens it as /dev/fd/3; Linux refuses that
# (ENXIO), so there a cat that ignores the interrupts sent to this process group relays to it.
# R on Windows cannot name descriptor 3; there the host serves a named pipe and names it.
pipe_name <- Sys.getenv("RHO_KERNEL_ANSWERS")
answers <- if (nzchar(pipe_name)) file(pipe_name, open = "wb") else
  tryCatch(suppressWarnings(file("/dev/fd/3", open = "w", raw = TRUE)),
    error = function(e) pipe("trap '' INT; exec cat >&3", open = "w"))
emit <- function(x) { writeLines(jsonlite::toJSON(x, auto_unbox = TRUE, null = "null", digits = NA, force = TRUE), answers); flush(answers) }
# srun forwards complete lines. Terminating the mark flushes a partial print
# without adding a visible newline to the person's console.
mark_end <- if (Sys.getenv("RHO_SLURM_STEP") == "1") "\n" else "\036"
marks <- 0L
.rho_in_say <- FALSE
# An answer about the running cell, after a mark that follows everything printed before it.
say <- function(x) {
  .rho_in_say <<- TRUE; on.exit(.rho_in_say <<- FALSE, add = TRUE)
  marks <<- marks + 1L
  cat("\036RHO:", marks, mark_end, sep = ""); flush(stdout())
  x$seq <- marks; emit(x)
}
input <- file("stdin"); open(input, "r")

clip <- function(text, n) if (nchar(text) > n) paste0(substr(text, 1, n - 1), "…") else text
describe <- function(x) {
  if (is.function(x)) return(clip(paste(deparse(base::args(x))[1], collapse = " "), 160))
  if (inherits(x, c("lm", "glm"))) return(clip(paste(class(x)[1], paste(deparse(formula(x)), collapse = " ")), 160))
  if (is.data.frame(x)) return(clip(paste(names(x), collapse = ", "), 160))
  if (is.list(x) && !is.null(names(x))) return(clip(paste(names(x), collapse = ", "), 160))
  line <- tryCatch(utils::capture.output(utils::str(x, max.level = 0, give.attr = FALSE, vec.len = 3))[1], error = function(e) "")
  clip(trimws(gsub("\\s+", " ", if (is.na(line)) "" else line)), 160)
}
# The first dispatch of a primitive such as dim() on an S4 class just loaded by readRDS answers as
# if it had no method (a DESeqResults lists 6, not 5828 × 6, until it is printed); asking the
# class what it extends settles the dispatch first, so a listing does not change between cells.
primed <- function(x) { if (isS4(x)) invisible(tryCatch(methods::is(x), error = function(e) NULL)); x }
variables <- function(most) {
  names <- ls(globalenv())
  shown <- utils::head(names, most)
  list(items = lapply(shown, function(n) {
    x <- primed(get(n, envir = globalenv()))
    d <- dim(x)
    list(name = n, type = class(x)[1],
         size = if (!is.null(d)) paste(d, collapse = " × ") else if (is.function(x) || is.environment(x)) "" else as.character(length(x)),
         bytes = as.numeric(utils::object.size(x)), summary = describe(x))
  }), omitted = length(names) - length(shown))
}
# What a cell's code reads and assigns, from its parsed text before it runs: the names it mentions
# other than a bare name it assigns to, the names it assigns to (also through x$a <-,
# names(x) <- and a for loop's variable), and its strings. A function's arguments and what it
# assigns for itself are its own: within a function only `<<-` assigns. A name mentioned after an
# assignment to it has ended (or after a loop's header) is the cell's own. Nothing is run to find them.
lineage_of <- function(code) {
  pd <- tryCatch(utils::getParseData(parse(text = code, keep.source = TRUE)), error = function(e) NULL)
  if (is.null(pd) || !nrow(pd)) return(list(mentioned = character(), assigned = character(), strings = character()))
  kids <- function(id) { k <- pd[pd$parent == id, ]; k[order(k$line1, k$col1), ] }
  within <- function(row) (pd$line1 > row$line1 | (pd$line1 == row$line1 & pd$col1 >= row$col1)) & (pd$line2 < row$line2 | (pd$line2 == row$line2 & pd$col2 <= row$col2))
  funs <- lapply(which(pd$token == "FUNCTION" | grepl("^'\\\\+'$", pd$token)), function(f) {
    inside <- within(pd[pd$id == pd$parent[f], ])
    list(inside = inside, own = pd$text[inside & pd$token == "SYMBOL_FORMALS"])
  })
  bare <- integer(); assigned <- character(); ends <- pd[0, c("line2", "col2")]
  targets <- lapply(which(pd$token %in% c("LEFT_ASSIGN", "EQ_ASSIGN", "RIGHT_ASSIGN")), function(op) {
    parts <- kids(pd$parent[op]); if (!nrow(parts)) return(NULL)
    side <- if (pd$token[op] == "RIGHT_ASSIGN") parts[nrow(parts), ] else parts[1, ]
    inner <- kids(side$id)
    if (nrow(inner) == 1 && inner$token == "SYMBOL") return(list(op = op, row = inner, bare = TRUE))
    named <- pd[within(side) & pd$token == "SYMBOL", ]
    if (nrow(named)) list(op = op, row = named[order(named$line1, named$col1), ][1, ], bare = FALSE)
  })
  loops <- lapply(which(pd$token == "forcond"), function(f) { v <- kids(pd$id[f]); v <- v[v$token == "SYMBOL", ]; if (nrow(v)) list(op = which(pd$parent == pd$id[f])[1], row = v[1, ], bare = TRUE) })
  for (t in Filter(Negate(is.null), c(targets, loops))) {
    if (t$bare) bare <- c(bare, t$row$id)
    holders <- Filter(function(f) funs[[f]]$inside[t$op], seq_along(funs))
    if (length(holders) && !(pd$text[t$op] %in% c("<<-", "->>"))) { for (f in holders) funs[[f]]$own <- c(funs[[f]]$own, t$row$text); next }
    assigned <- c(assigned, t$row$text); ends <- rbind(ends, pd[pd$id == pd$parent[t$op], c("line2", "col2")])
  }
  own <- logical(nrow(pd))
  for (f in funs) own <- own | (f$inside & pd$text %in% f$own)
  # The part named after $ or @ (m$x) is a field of the value, not a value of the session.
  for (sign in which(pd$token %in% c("'$'", "'@'"))) { after <- kids(pd$parent[sign]); own <- own | pd$id %in% after$id[which(after$id == pd$id[sign]) + 1L] }
  earlier <- vapply(seq_len(nrow(pd)), function(i) any(assigned == pd$text[i] & (ends$line2 < pd$line1[i] | (ends$line2 == pd$line1[i] & ends$col2 < pd$col1[i]))), logical(1))
  words <- pd[pd$token %in% c("SYMBOL", "SYMBOL_FUNCTION_CALL") & !(pd$id %in% bare) & !own & !earlier, "text"]
  # A string that indexes a value (ann[, c("Locus.Tag")], x[["trimmed"]]) names a part, not a path.
  index <- logical(nrow(pd))
  for (b in which(pd$token %in% c("'['", "LBB"))) { args <- kids(pd$parent[b]); args <- args[args$line1 > pd$line1[b] | (args$line1 == pd$line1[b] & args$col1 > pd$col1[b]), ]; for (k in seq_len(nrow(args))) index <- index | within(args[k, ]) }
  quoted <- pd[pd$token == "STR_CONST" & !index, "text"]
  list(mentioned = unique(words), assigned = unique(assigned), strings = unique(substring(quoted, 2, nchar(quoted) - 1)))
}
# The strings that name a place in the project, each as its project path, with the file's or
# folder's size and time before the cell. A path outside the project is not followed. At most
# `most` strings are looked at; those that look like a file's path (a folder or an extension)
# come first, so a script's many labels do not crowd out the file it writes at its end.
project_paths <- function(strings, most = 32L) {
  # Paths are compared with / as their separator, which Windows also takes (C:/data/x.csv).
  root <- normalizePath(getwd(), winslash = "/")
  s <- strings[nchar(strings) > 0 & nchar(strings) < 512 & !grepl("[\n\r\t]", strings)]
  s <- utils::head(s[order(!grepl("/|\\.[A-Za-z][A-Za-z0-9]{0,7}$", s))], most)
  out <- list()
  for (p in s) {
    full <- if (grepl("^(/|~|[A-Za-z]:[/\\\\])", p)) path.expand(p) else file.path(root, p)
    dir <- suppressWarnings(normalizePath(dirname(full), winslash = "/", mustWork = FALSE))
    # The folder may not be there yet: one the cell makes before it writes into it.
    if (basename(full) %in% c(".", "..") || (!dir.exists(dir) && grepl("(^|/)[.][.](/|$)", p))) next
    full <- file.path(dir, basename(full))
    if (!startsWith(full, paste0(root, "/"))) next
    out[substring(full, nchar(root) + 2)] <- list(stamp(full))
  }
  out
}
stamp <- function(file) { i <- file.info(file, extra_cols = FALSE); if (is.na(i$size)) NULL else if (isTRUE(i$isdir)) c(-1, as.numeric(i$mtime)) else c(i$size, as.numeric(i$mtime)) }
# Each named file the cell left in place is one it read; one it made or changed is one it wrote.
# A folder ends in /: one whose entries changed was written to. A folder that holds another named
# path is left to that path.
.rho_in_cell <- FALSE
.rho_runtime_io <- list()
.rho_note_io <- function(target, how = "read") tryCatch({
  if (!.rho_in_cell || own_devices || length(.rho_runtime_io) >= 256L) return(invisible())
  if (!is.character(target) || !length(target)) return(invisible())
  for (item in target[seq_len(min(length(target), 16L))]) {
    if (is.na(item) || !nzchar(item) || nchar(item) >= 512L || grepl("[\r\n\t]|^[A-Za-z][A-Za-z0-9+.-]*://", item)) next
    .rho_runtime_io[[length(.rho_runtime_io) + 1L]] <<- list(path = item, how = how)
  }
  invisible()
}, error = function(e) invisible())

.rho_make_tracer <- function(args, how = "read", mode_arg = NULL) {
  fn <- function(env) tryCatch({
    if (!.rho_in_cell || .rho_in_say || own_devices || length(.rho_runtime_io) >= 256L) return(invisible())
    target <- NULL
    for (nm in args) {
      val <- tryCatch(get0(nm, envir = env, inherits = FALSE), error = function(e) NULL)
      if (is.character(val) && length(val) && any(nzchar(val))) { target <- val; break }
    }
    if (is.null(target)) return(invisible())
    actual_how <- how
    if (!is.null(mode_arg)) {
      m <- tryCatch(get0(mode_arg, envir = env, inherits = FALSE), error = function(e) NULL)
      actual_how <- if (is.character(m) && length(m) == 1L && grepl("[wax+]", m)) "wrote" else "read"
    }
    .rho_note_io(target, actual_how)
    invisible()
  }, error = function(e) invisible())
  substitute(F(environment()), list(F = fn))
}

.rho_trace_fn <- function(ns, fn, expr) tryCatch({
  if (!exists(fn, envir = ns, inherits = FALSE)) return(invisible())
  invisible(utils::capture.output(suppressMessages(
    trace(what = fn, tracer = expr, where = ns, print = FALSE)
  )))
}, error = function(e) invisible())

.rho_hook_base_io <- function() {
  b <- asNamespace("base"); u <- asNamespace("utils")
  conn_tr <- .rho_make_tracer("description", "read", "open")
  read_file_tr <- .rho_make_tracer("file", "read")
  wrote_file_tr <- .rho_make_tracer("file", "wrote")
  for (fn in c("file", "gzfile", "bzfile", "xzfile")) .rho_trace_fn(b, fn, conn_tr)
  for (fn in c("readRDS", "load", "source")) .rho_trace_fn(b, fn, read_file_tr)
  for (fn in c("saveRDS", "save", "cat")) .rho_trace_fn(b, fn, wrote_file_tr)
  .rho_trace_fn(b, "readLines", .rho_make_tracer("con", "read"))
  .rho_trace_fn(b, "writeLines", .rho_make_tracer("con", "wrote"))
  for (fn in c("read.table", "read.csv", "read.csv2", "read.delim", "read.delim2")) .rho_trace_fn(u, fn, read_file_tr)
  for (fn in c("write.table", "write.csv", "write.csv2")) .rho_trace_fn(u, fn, wrote_file_tr)
}
.rho_hook_pkg_io <- function(pkg) tryCatch({
  ns <- asNamespace(pkg)
  if (identical(pkg, "data.table")) {
    .rho_trace_fn(ns, "fread", .rho_make_tracer(c("file", "input"), "read"))
    .rho_trace_fn(ns, "fwrite", .rho_make_tracer("file", "wrote"))
  } else if (identical(pkg, "readr")) {
    r_tr <- .rho_make_tracer("file", "read"); w_tr <- .rho_make_tracer("file", "wrote")
    for (fn in c("read_csv", "read_csv2", "read_tsv", "read_delim", "read_fwf", "read_table", "read_lines", "read_file", "read_rds")) .rho_trace_fn(ns, fn, r_tr)
    for (fn in c("write_csv", "write_csv2", "write_tsv", "write_delim", "write_lines", "write_file", "write_rds", "write_excel_csv")) .rho_trace_fn(ns, fn, w_tr)
  } else if (identical(pkg, "vroom")) {
    for (fn in c("vroom", "vroom_lines")) .rho_trace_fn(ns, fn, .rho_make_tracer("file", "read"))
    .rho_trace_fn(ns, "vroom_write", .rho_make_tracer("file", "wrote"))
  } else if (identical(pkg, "arrow")) {
    for (fn in c("read_parquet", "read_feather", "read_ipc_stream", "read_csv_arrow", "read_json_arrow")) .rho_trace_fn(ns, fn, .rho_make_tracer("file", "read"))
    .rho_trace_fn(ns, "open_dataset", .rho_make_tracer("sources", "read"))
    for (fn in c("write_parquet", "write_feather", "write_ipc_stream", "write_csv_arrow")) .rho_trace_fn(ns, fn, .rho_make_tracer("sink", "wrote"))
    .rho_trace_fn(ns, "write_dataset", .rho_make_tracer("path", "wrote"))
  } else if (identical(pkg, "readxl")) {
    for (fn in c("read_excel", "read_xls", "read_xlsx")) .rho_trace_fn(ns, fn, .rho_make_tracer("path", "read"))
  } else if (identical(pkg, "qs")) {
    .rho_trace_fn(ns, "qread", .rho_make_tracer("file", "read"))
    .rho_trace_fn(ns, "qsave", .rho_make_tracer("file", "wrote"))
  }
}, error = function(e) invisible())

.rho_hook_base_io()
for (.rho_pkg in c("data.table", "readr", "vroom", "arrow", "readxl", "qs")) {
  if (.rho_pkg %in% loadedNamespaces()) .rho_hook_pkg_io(.rho_pkg)
  setHook(packageEvent(.rho_pkg, "onLoad"), local({ p <- .rho_pkg; function(...) .rho_hook_pkg_io(p) }))
}

touched <- function(before) {
  out <- list()
  for (p in names(before)) {
    now <- stamp(file.path(getwd(), p)); was <- before[[p]]
    if (is.null(now)) next
    folder <- now[1] == -1
    if (folder && any(startsWith(setdiff(names(before), p), paste0(p, "/")))) next
    out[[length(out) + 1L]] <- list(path = if (folder) paste0(p, "/") else p, how = if (!is.null(was) && identical(was, now)) "read" else "wrote")
  }
  out
}

observed_touched <- function(before, runtime_io = list(), plot_folder = NULL) {
  root <- normalizePath(getwd(), winslash = "/", mustWork = FALSE)
  pfold <- if (!is.null(plot_folder) && file.exists(plot_folder)) normalizePath(plot_folder, winslash = "/", mustWork = FALSE) else NULL
  rt_map <- list()
  for (ev in runtime_io) {
    full_cand <- absolute(ev$path)
    if (!file.exists(full_cand)) next
    full <- normalizePath(full_cand, winslash = "/", mustWork = FALSE)
    if (!startsWith(full, paste0(root, "/"))) next
    if (!is.null(pfold) && (identical(full, pfold) || startsWith(full, paste0(pfold, "/")))) next
    rel <- substring(full, nchar(root) + 2L)
    parts <- strsplit(rel, "/", fixed = TRUE)[[1]]
    if (any(parts %in% c(".rho", ".git", ".."))) next
    if (isTRUE(file.info(full, extra_cols = FALSE)$isdir)) rel <- paste0(sub("/+$", "", rel), "/")
    prev <- rt_map[[rel]]
    if (!identical(prev, "wrote")) rt_map[[rel]] <- ev$how
  }
  for (p in names(before)) {
    now <- stamp(file.path(getwd(), p)); was <- before[[p]]
    if (is.null(now)) next
    folder <- now[1] == -1
    if (folder && any(startsWith(setdiff(names(before), p), paste0(p, "/")))) next
    key <- if (folder) paste0(p, "/") else p
    if (is.null(was) || !identical(was, now)) rt_map[[key]] <- "wrote"
  }
  all_keys <- names(rt_map)
  out <- list()
  for (key in all_keys) {
    if (length(out) >= 32L) break
    if (endsWith(key, "/") && any(all_keys != key & startsWith(all_keys, key))) next
    out[[length(out) + 1L]] <- list(path = key, how = rt_map[[key]])
  }
  out
}
same <- function(a, b) length(a) == length(b) && all(vapply(seq_along(a), function(j) identical(a[[j]], b[[j]]), logical(1)))
# What a page draws: its display list without the calls that only set graphics state, such as the
# par() a plot function calls before it starts a new page.
quiet <- c("C_par", "palette", "palette2", "C_layout")
drawn <- function(list) Filter(function(e) !(tryCatch({ f <- e[[2]][[1]]; if (is.list(f) && !is.null(f$name)) f$name else "" }, error = function(err) "") %in% quiet), list)
# A plot that only adds to the one before it (a line drawn over points) replaces it.
final_plots <- function(plots) {
  keep <- rep(TRUE, length(plots))
  for (i in seq_along(plots)[-length(plots)]) {
    a <- plots[[i]][[1]]; b <- plots[[i + 1]][[1]]
    if (length(b) >= length(a) && same(a, b[seq_along(a)])) keep[i] <- FALSE
  }
  plots[keep]
}
# The call a condition came from, as the console names it; one raised by the cell itself at top
# level names none (the runner's own eval is not the person's code).
call_text <- function(condition) {
  call <- conditionCall(condition)
  if (is.null(call) || identical(call, quote(eval(expr, globalenv())))) return("")
  paste0(" in ", paste(deparse(call, nlines = 1), collapse = " "))
}

# Plots are recorded on a device that draws nothing. It stays open for the session, as the
# console's does, so a later cell can draw over an earlier cell's plot (a line over its points).
# A page is recorded before a new page starts and after each top-level expression, so a script
# that draws several keeps each; a cell reports the pages it drew or changed, drawn to files at
# its end. A device the code opens itself is its own.
device <- NULL; seen <- NULL; plots <- list()
# Plugins can describe what a page draws (RHO_KERNEL_EXTENSIONS names their R files). Each file is
# sourced into an environment of its own; page_object() names the object a page starts drawing,
# and describe_page() writes a record beside the page's picture. One that fails is left out, and a
# page whose object no extension describes stays a picture.
extensions <- list()
for (encoded in list()) { # RHO_REMOTE_DESCRIBERS
  env <- new.env(parent = baseenv())
  ok <- tryCatch({ eval(parse(text = rawToChar(jsonlite::base64_dec(encoded))), envir = env); TRUE }, error = function(e) FALSE)
  if (ok) extensions[[length(extensions) + 1]] <- env
}
for (file in strsplit(Sys.getenv("RHO_KERNEL_EXTENSIONS"), .Platform$path.sep, fixed = TRUE)[[1]]) {
  if (!nzchar(file)) next
  env <- new.env(parent = baseenv())
  if (!inherits(tryCatch(sys.source(file, envir = env), error = function(e) e), "error")) extensions[[length(extensions) + 1]] <- env
}
page_object <- NULL
# Pages the code saved to files of its own (ggsave): an extension names the plot, the file and the
# size, and the page is described when the cell ends, once the file is written. A file saved twice
# keeps its last page.
saving <- list()
absolute <- function(file) if (grepl("^(/|~|[A-Za-z]:[/\\\\])", file)) path.expand(file) else file.path(getwd(), file)
# A device the code opens on a file (png(), pdf(), svg() and the others grDevices names) is noted
# with its file. Each page drawn there is recorded as it is drawn: before the next page starts,
# after each top-level expression and before dev.off() closes it. When it closes, its last page (or
# each page, for a file name numbered with %d) is described as a figure of its file, as a page
# ggsave() saved is. The runner's own devices are not noted. A device opened through a function a
# package imported before the session started is not seen; its file stays a picture.
drawing <- list(); closed <- list(); own_devices <- FALSE
numbered <- function(file) grepl("%[#0 +-]*[0-9]*d", file)
file_snapshot <- function(d) {
  key <- as.character(d); f <- drawing[[key]]
  if (is.null(f) || !length(f$pages) || !(d %in% grDevices::dev.list())) return()
  current <- grDevices::dev.cur(); if (current != d) grDevices::dev.set(d)
  p <- tryCatch(grDevices::recordPlot(), error = function(e) NULL); size <- grDevices::dev.size("in")
  if (current != d) grDevices::dev.set(current)
  if (!is.null(p) && length(drawn(p[[1]]))) drawing[[key]]$pages[[length(f$pages)]] <<- c(f$pages[[length(f$pages)]][c("object")], list(recorded = p, width = size[1], height = size[2]))
}
file_page <- function(d, grid) {
  key <- as.character(d)
  if (is.null(drawing[[key]])) return()
  # before.plot.new also fires for each panel of layout()/mfrow. Resetting the
  # display list there loses the first panel and its shared viewport.
  if (!grid && length(drawing[[key]]$pages) && !graphics::par("page")) return()
  file_snapshot(d)
  # Keep PDF pages up to the cell budget. Other unnumbered formats keep only the last page.
  n <- length(drawing[[key]]$pages)
  pdf <- grepl("[.]pdf$", drawing[[key]]$file, ignore.case = TRUE)
  if (n && !numbered(drawing[[key]]$file) && (!pdf || n > page_limit)) drawing[[key]]$pages[[n]] <<- list(object = NULL)
  object <- NULL
  if (grid) for (env in extensions) if (is.function(env$page_object)) {
    found <- tryCatch(env$page_object(), error = function(e) NULL)
    if (!is.null(found)) { object <- list(env = env, object = found); break }
  }
  drawing[[key]]$pages[[n + 1L]] <<- list(object = object)
}
device_opening <- function(env) assign(".rho_devices", grDevices::dev.list(), envir = env)
device_opened <- function(env) tryCatch({
  d <- grDevices::dev.cur(); before <- get0(".rho_devices", envir = env, inherits = FALSE)
  if (d == 1L || d %in% before) return(invisible())
  # A device number is used again once its device is closed; the runner's own device is never noted.
  drawing[[as.character(d)]] <<- NULL
  file <- get0("filename", envir = env, inherits = FALSE) %||% get0("file", envir = env, inherits = FALSE)
  if (own_devices || identical(d, device) || !is.character(file) || length(file) != 1L || !nzchar(file)) return(invisible())
  # Record layout and par calls before the first plot. R resets at actual page boundaries.
  grDevices::dev.control("enable")
  drawing[[as.character(d)]] <<- list(file = absolute(file), pages = list())
  invisible()
}, error = function(e) invisible())
device_closing <- function(which) tryCatch({
  d <- as.integer(which); key <- as.character(d)
  if (length(d) != 1L || is.na(d) || is.null(drawing[[key]])) return(invisible())
  file_snapshot(d)
  closed[[length(closed) + 1L]] <<- drawing[[key]]; drawing[[key]] <<- NULL
  invisible()
}, error = function(e) invisible())
invisible(utils::capture.output(suppressMessages(tryCatch(
  for (where in list(asNamespace("grDevices"), as.environment("package:grDevices"))) {
    for (f in intersect(c("png", "jpeg", "tiff", "bmp", "svg", "pdf", "cairo_pdf"), ls(where)))
      trace(f, tracer = substitute(F(environment()), list(F = device_opening)), exit = substitute(F(environment()), list(F = device_opened)), where = where, print = FALSE)
    trace("dev.off", tracer = substitute(F(which), list(F = device_closing)), where = where, print = FALSE)
  }, error = function(e) NULL))))
started_page <- function(grid) {
  current <- grDevices::dev.cur()
  if (!is.null(device) && current != device) {
    if (grid) for (env in extensions) if (is.function(env$saved_page)) {
      found <- tryCatch(env$saved_page(), error = function(e) NULL)
      if (!is.null(found)) { found$env <- env; saving[[absolute(found$file)]] <<- found; drawing[[as.character(current)]] <<- NULL; return() }
    }
    file_page(current, grid)
    return()
  }
  if (is.null(device) || grDevices::dev.cur() != device) return()
  # The same drawing on a new page is new output, e.g. after a missing package
  # was installed. Still ignore unchanged snapshots between ordinary expressions.
  if (.rho_in_cell && !own_devices) seen <<- NULL
  page_object <<- NULL
  if (!grid) return()
  for (env in extensions) if (is.function(env$page_object)) {
    found <- tryCatch(env$page_object(), error = function(e) NULL)
    if (!is.null(found)) { page_object <<- list(env = env, object = found); return() }
  }
}
recording <- function() {
  # A file the code opened and has not closed stays where it draws, as in the R console.
  if (!is.null(drawing[[as.character(grDevices::dev.cur())]])) return()
  if (!is.null(device) && device %in% grDevices::dev.list()) { grDevices::dev.set(device); return() }
  grDevices::pdf(NULL, width = 7, height = 5); grDevices::dev.control("enable")
  device <<- grDevices::dev.cur(); seen <<- NULL
}
snapshot <- function() {
  if (is.null(device) || !(device %in% grDevices::dev.list())) return()
  current <- grDevices::dev.cur(); if (current != device) grDevices::dev.set(device)
  p <- grDevices::recordPlot()
  if (current != device) grDevices::dev.set(current)
  if (length(drawn(p[[1]])) && !(length(seen) && same(drawn(p[[1]]), drawn(seen)))) { attr(p, "rho_page") <- page_object; plots[[length(plots) + 1]] <<- p; seen <<- p[[1]] }
}
setHook("before.plot.new", function() { snapshot(); started_page(FALSE) })
setHook("before.grid.newpage", function() { snapshot(); started_page(TRUE) })

# A headless server can default to Xlib even when Cairo is available. Select a device
# just for the preview, leaving the session's bitmapType and any user devices alone.
preview_png <- function(file, recorded) {
  before <- grDevices::dev.cur()
  on.exit(if (before %in% grDevices::dev.list()) grDevices::dev.set(before))
  if (identical(getOption("bitmapType"), "Xlib") && !nzchar(Sys.getenv("DISPLAY")) && isTRUE(capabilities("cairo"))) {
    grDevices::png(file, width = 7, height = 5, units = "in", res = 144, type = "cairo")
  } else grDevices::png(file, width = 7, height = 5, units = "in", res = 144)
  mine <- grDevices::dev.cur()
  on.exit(if (mine %in% grDevices::dev.list()) grDevices::dev.off(mine), add = TRUE, after = FALSE)
  grDevices::replayPlot(recorded)
}

# A page drawn on a file, ready to be described as that file: the object an extension named when
# the page started, else the page as it was recorded.
drawn_page <- function(p) list(env = p$object$env %||% Find(function(env) is.function(env$describe_page), extensions),
  object = p$object$object %||% p$recorded, width = p$width, height = p$height, recorded = p$recorded, quiet = TRUE)
page_limit <- 0L
run <- function(msg) {
  page_limit <<- msg$maxPlots
  box <- keep_fork(msg); on.exit(drop_fork(box), add = TRUE)
  id <- msg$id; plots <<- list(); saving <<- list(); closed <<- list(); own_devices <<- FALSE; ok <- TRUE; interrupted <- FALSE
  known <- ls(globalenv()); seen <- lineage_of(msg$code); files <- project_paths(seen$strings)
  .rho_runtime_io <<- list(); .rho_in_cell <<- TRUE
  recording()
  tryCatch({
    exprs <- tryCatch(parse(text = msg$code, keep.source = FALSE), error = function(e) {
      ok <<- FALSE; say(list(id = id, kind = "error", text = paste0("Error: ", conditionMessage(e), "\n"))); NULL })
    for (expr in exprs) {
      went <- withCallingHandlers(
        tryCatch({
          shown <- withVisible(eval(expr, globalenv()))
          if (shown$visible) { if (isS4(shown$value)) methods::show(shown$value) else print(shown$value) }
          TRUE
        }, error = function(e) { ok <<- FALSE; say(list(id = id, kind = "error", text = paste0("Error", call_text(e), ": ", conditionMessage(e), "\n"))); FALSE }),
        warning = function(w) { say(list(id = id, kind = "warning", text = paste0("Warning", call_text(w), ": ", conditionMessage(w), "\n"))); invokeRestart("muffleWarning") },
        message = function(m) { say(list(id = id, kind = "stderr", text = conditionMessage(m))); invokeRestart("muffleMessage") })
      snapshot()
      for (key in names(drawing)) file_snapshot(as.integer(key))
      if (!went) break
    }
  }, interrupt = function(e) { interrupted <<- TRUE; ok <<- FALSE; cat("\n") }, finally = { .rho_in_cell <<- FALSE })
  rt_snapshot <- .rho_runtime_io; .rho_runtime_io <<- list()
  # A session on a server draws in its own temporary folder and sends each plot with its answer.
  # The devices drawn on from here are the runner's own.
  own_devices <<- TRUE
  shown <- final_plots(plots); plots <<- list()
  send_plot <- function(i) {
    file <- file.path(if (is.null(msg$plots)) tempdir() else msg$plots, paste0(id, "-", i, ".png"))
    if (isTRUE(msg$inline)) on.exit(unlink(file))
    preview_png(file, shown[[i]])
    if (!isTRUE(file.size(file) > 0)) stop("The PNG device produced no image.")
    plot <- list(id = id, kind = "plot", file = file, width = 1008, height = 720)
    # A page no extension named an object for (base graphics) is offered to them as it was recorded.
    page <- attr(shown[[i]], "rho_page")
    if (!is.null(page$object) && inherits(page$object, "ggplot")) {
      candidates <- utils::head(ls(globalenv()), msg$maxVariables)
      plot$names <- strings(Filter(function(n) !bindingIsActive(n, globalenv()) &&
        tryCatch(identical(get(n, envir = globalenv()), page$object), error = function(e) FALSE), candidates))
    }
    if (is.null(page)) for (env in extensions) if (is.function(env$describe_page)) { page <- list(env = env, object = shown[[i]]); break }
    if (!is.null(page) && is.function(page$env$describe_page)) {
      described <- tryCatch(page$env$describe_page(page$object, file, 7, 5, recorded = shown[[i]]), error = function(e) list(problem = conditionMessage(e)))
      if (!is.null(described$problem)) plot$figureProblem <- as.character(described$problem)[1] else if (!is.null(described)) plot$figure <- described
    }
    if (isTRUE(msg$inline)) {
      record <- sub("\\.png$", ".figure.json", file)
      if (file.exists(record)) {
        size <- file.size(record)
        if (size <= msg$maxFigureBytes) plot$figureData <- jsonlite::base64_enc(readBin(record, "raw", size))
        else plot$figureProblem <- "The remote figure exceeds maxFigureBytes."
        unlink(record)
      }
    }
    if (isTRUE(msg$inline)) plot$data <- jsonlite::base64_enc(readBin(file, "raw", file.size(file)))
    say(plot)
  }
  for (i in seq_along(shown)) {
    if (i > msg$maxPlots) break
    tryCatch(send_plot(i), error = function(e) {
      ok <<- FALSE
      say(list(id = id, kind = "error", text = paste0("Plot preview failed after evaluation: ", conditionMessage(e), "\n")))
    }, interrupt = function(e) { interrupted <<- TRUE; ok <<- FALSE })
    if (interrupted) break
  }
  # A page saved to a file in the project is described at the size it was saved at; its record is
  # kept with the cell's plots. A session on a server keeps none: its files are not here.
  # Files the code drew to and closed, or whose device is gone, join them: a file numbered with %d
  # holds each page, PDF pages share one path and retain their page numbers, any other file holds its last page.
  for (key in names(drawing)) if (!(as.integer(key) %in% grDevices::dev.list())) { closed[[length(closed) + 1L]] <<- drawing[[key]]; drawing[[key]] <<- NULL }
  for (f in closed) {
    n <- length(f$pages)
    if (!n) next
    if (numbered(f$file)) { for (j in seq_len(n)) if (!is.null(f$pages[[j]]$recorded)) saving[[sprintf(f$file, j)]] <<- drawn_page(f$pages[[j]]) }
    else if (n > 1L && grepl("[.]pdf$", f$file, ignore.case = TRUE)) saving[[f$file]] <<- list(pages = f$pages)
    else if (!is.null(f$pages[[n]]$recorded)) saving[[f$file]] <<- drawn_page(f$pages[[n]])
  }
  closed <<- list()
  saved <- saving; saving <<- list()
  if (!isTRUE(msg$inline) && !is.null(msg$plots)) {
    root <- normalizePath(getwd(), winslash = "/")
    k <- 0L
    for (named in names(saved)) {
      if (k >= msg$maxPlots) break
      page <- saved[[named]]
      if (!file.exists(named)) next
      full <- normalizePath(named, winslash = "/")
      if (!startsWith(full, paste0(root, "/"))) next
      pages <- page$pages
      for (j in seq_len(if (is.null(pages)) 1L else length(pages))) {
        if (k >= msg$maxPlots) break
        if (!is.null(pages)) page <- drawn_page(pages[[j]])
        described <- if (!is.null(page$problem)) list(problem = page$problem) else if (is.function(page$env$describe_page))
          tryCatch(page$env$describe_page(page$object, full, page$width, page$height, file.path(msg$plots, paste0(id, "-s", k + 1L, ".figure.json")), recorded = page$recorded),
            error = function(e) list(problem = conditionMessage(e)))
        # A page drawn on a file that no extension describes (a lattice page) stays a picture without a word.
        if (is.null(described) && isTRUE(page$quiet)) next
        k <- k + 1L
        out <- list(id = id, kind = "saved", path = substring(full, nchar(root) + 2), number = k)
        if (!is.null(described$problem)) out$figureProblem <- as.character(described$problem)[1] else if (!is.null(described)) out$figure <- described
        if (!is.null(pages)) { out$page <- j; out$pages <- length(pages) }
        say(out)
      }
    }
  }
  own_devices <<- FALSE
  say(list(id = id, kind = "done", ok = ok, interrupted = interrupted, variables = variables(msg$maxVariables),
    used = I(intersect(seen$mentioned, known)), assigned = I(seen$assigned), files = touched(files),
    observedFiles = observed_touched(files, rt_snapshot, msg$plots)))
}

# Looking at a value without changing it: what kind of thing it is and its facts, a page of its
# rows, elements or parts, and the code that reaches each part. Nothing is printed to standard
# output and nothing is assigned in the global environment; a value's own print method may run
# for its printed form. Every list, page and text is cut at the limits the host sends.
strings <- function(x) I(as.character(x))
sym <- function(n) if (nzchar(n) && identical(make.names(n), n)) n else paste0("`", gsub("`", "\\\\`", n), "`")
size_of <- function(x) { d <- dim(primed(x)); if (!is.null(d)) paste(d, collapse = " × ") else if (is.function(x) || is.environment(x)) "" else as.character(length(x)) }
# A page of values as R prints them in a table, each cut to a cell's width.
# A column of results (coefficients) has each value at its own precision, without padding.
cells <- function(v, width, each = FALSE) {
  if (length(v) == 0) return(character(0))
  out <- if (is.factor(v)) as.character(v)
    else if (is.list(v)) vapply(v, function(e) paste0("<", class(e)[1], if (length(e) != 1) paste0(" ", length(e)) else "", ">"), "")
    else if (is.double(v)) if (each) vapply(v, function(e) format(e, digits = 6), "") else format(v, digits = 6, trim = TRUE)
    else if (inherits(v, c("Date", "POSIXt"))) format(v)
    else as.character(v)
  out[is.na(v) & !is.list(v)] <- "NA"
  vapply(out, function(s) clip(s, width), "", USE.NAMES = FALSE)
}
number <- function(v) format(signif(v, 6), trim = TRUE)
column_summary <- function(v, limits) {
  n <- length(v)
  if (is.numeric(v) && !all(is.na(v))) return(paste(number(min(v, na.rm = TRUE)), "–", number(max(v, na.rm = TRUE))))
  if (is.factor(v)) return(paste(nlevels(v), "levels"))
  if (is.logical(v)) return(paste(sum(v, na.rm = TRUE), "TRUE"))
  if (inherits(v, c("Date", "POSIXt")) && !all(is.na(v))) return(paste(format(min(v, na.rm = TRUE)), "–", format(max(v, na.rm = TRUE))))
  if (is.character(v) && n <= limits$maxSortRows) return(paste(length(unique(v)), "distinct"))
  ""
}
# One page of a table's rows, optionally filtered and ordered; the row labels name the rows as they are.
table_page <- function(df, msg, labels = NULL, each = FALSE) {
  limits <- msg$limits
  n <- nrow(df); total <- ncol(df); shown <- seq_len(min(total, limits$maxColumns))
  if (is.null(labels)) labels <- if (.row_names_info(df) > 0) rownames(df) else as.character(seq_len(n))
  matched <- seq_len(n); filtered_by <- NULL; filter_refused <- NULL
  if (!is.null(msg$filter)) {
    fcol <- msg$filter$column; fop <- msg$filter$op; fval <- msg$filter$value
    if (n > limits$maxSortRows) filter_refused <- paste("Filtering takes at most", limits$maxSortRows, "rows.")
    else if (is.numeric(fcol) && length(fcol) == 1 && (fcol == -1 || (fcol >= 0 && fcol + 1 <= total))) {
      vec <- if (fcol < 0) as.character(labels) else df[[fcol + 1]]
      keep <- if (identical(fop, "isNull")) {
        if (is.list(vec)) vapply(vec, is.null, logical(1))
        else is.na(vec) | (!is.numeric(vec) & !is.logical(vec) & !nzchar(trimws(as.character(vec))))
      } else if (identical(fop, "contains")) {
        needle <- tolower(as.character(if (is.null(fval)) "" else fval))
        !is.na(vec) & grepl(needle, tolower(as.character(vec)), fixed = TRUE)
      } else if (identical(fop, "eq")) {
        if (is.numeric(vec)) {
          target <- suppressWarnings(as.numeric(fval))
          if (is.na(target)) rep(FALSE, n) else !is.na(vec) & vec == target
        } else if (is.logical(vec)) {
          target <- if (is.logical(fval)) fval else identical(tolower(as.character(fval)), "true")
          !is.na(vec) & vec == target
        } else {
          !is.na(vec) & as.character(vec) == as.character(if (is.null(fval)) "" else fval)
        }
      } else if (identical(fop, "lt") || identical(fop, "gt")) {
        numv <- if (is.numeric(vec)) vec else suppressWarnings(as.numeric(as.character(vec)))
        target <- suppressWarnings(as.numeric(fval))
        if (is.na(target)) rep(FALSE, n) else !is.na(numv) & (if (identical(fop, "lt")) numv < target else numv > target)
      } else rep(TRUE, n)
      matched <- which(!is.na(keep) & keep)
      filtered_by <- msg$filter
    }
  }
  m <- length(matched)
  ordering <- matched; sorted <- NULL; refused <- NULL
  if (!is.null(msg$sort) && (msg$sort$column == -1 || (msg$sort$column >= 0 && msg$sort$column + 1 <= total))) {
    if (n > limits$maxSortRows) refused <- paste("Sorting takes at most", limits$maxSortRows, "rows.")
    else if (m > 0) {
      key <- if (msg$sort$column < 0) as.character(labels[matched]) else df[[msg$sort$column + 1]][matched]
      ordering <- matched[order(key, decreasing = isTRUE(msg$sort$descending), na.last = TRUE)]
      sorted <- msg$sort
    } else sorted <- msg$sort
  }
  offset <- if (m > 0) min(msg$offset, max(0, m - 1)) else 0
  rows <- if (m > 0) ordering[seq(offset + 1, min(m, offset + msg$limit))] else integer(0)
  names_ <- names(df); if (is.null(names_)) names_ <- paste0("V", seq_len(total))
  list(rows = n, filtered = m, columnsTotal = total, offset = offset, rowLabels = strings(labels[rows]), sort = sorted, sortRefused = refused, filter = filtered_by, filterRefused = filter_refused,
       columns = lapply(shown, function(j) { v <- df[[j]]
         list(name = names_[j], type = class(v)[1], numeric = is.numeric(v), missing = sum(is.na(v)), summary = column_summary(v, limits), values = strings(cells(v[rows], limits$maxCellChars, each))) }))
}
# The parts a value is made of, and how code reaches each one.
parts <- function(x) {
  if (isS4(x)) { nm <- methods::slotNames(x); return(list(names = nm, get = function(i) methods::slot(x, nm[i]), code = function(e, i) paste0(e, "@", nm[i]))) }
  if (is.environment(x)) { nm <- sort(ls(x)); return(list(names = nm, get = function(i) get(nm[i], envir = x), code = function(e, i) paste0(e, "$", sym(nm[i])))) }
  if (is.list(x)) {
    nm <- names(x); if (is.null(nm)) nm <- rep("", length(x)); nm[is.na(nm)] <- ""
    once <- !(duplicated(nm) | duplicated(nm, fromLast = TRUE))
    return(list(names = nm, get = function(i) x[[i]], code = function(e, i) if (nzchar(nm[i]) && once[i]) paste0(e, "$", sym(nm[i])) else paste0(e, "[[", i, "]]")))
  }
  NULL
}
models <- c("lm", "glm", "nls", "aov", "coxph", "survreg", "lme", "merMod", "gam", "polr", "multinom", "negbin", "betareg", "rq", "loess", "Arima")
kind_of <- function(x) {
  if (is.data.frame(x) || (is.matrix(x) && length(dim(x)) == 2)) "table"
  else if (inherits(x, models) || inherits(x, "htest")) "model"
  else if (is.function(x)) "function"
  else if (is.atomic(x) && is.null(dim(x)) && length(x) == 1 && is.null(names(x)) && !is.factor(x)) "value"
  else if (is.atomic(x) && (is.null(dim(x)) || length(dim(x)) == 1)) "vector"
  else if (is.list(x) || is.environment(x) || isS4(x)) "list"
  else "other"
}
printed <- function(x, limits, label) {
  lines <- tryCatch(utils::capture.output(print(x)), error = function(e) paste("It could not be printed:", conditionMessage(e)))
  text <- paste(lines, collapse = "\n")
  cut <- nchar(text, type = "bytes") > limits$maxText
  if (cut) text <- substr(text, 1, limits$maxText)
  list(label = label, text = text, cut = cut)
}
describe_value <- function(x, msg, name, code, trail) {
  limits <- msg$limits; facts <- list()
  fact <- function(label, value) if (!is.null(value) && length(value) && !all(is.na(value))) facts[[length(facts) + 1]] <<- list(label = label, value = clip(paste(value, collapse = " "), 200))
  # ggplot2 3.x plots are lists. Draw them on the inspection device when
  # requested, while retaining their traversable parts for ordinary reads.
  kind <- if (isTRUE(msg$picture) && inherits(x, "ggplot")) "other" else kind_of(x)
  out <- list(name = name, expression = code, trail = trail, kind = kind, type = class(x)[1], size = size_of(x), bytes = as.numeric(utils::object.size(x)))
  if (kind == "table") {
    # A matrix or a two-way table of counts keeps its rows and columns.
    df <- if (is.data.frame(x)) x else as.data.frame(unclass(x), stringsAsFactors = FALSE)
    fact("Rows", nrow(df)); fact("Columns", ncol(df)); fact("Missing values", sum(vapply(df, function(v) sum(is.na(v)), 0)))
    out$table <- table_page(df, msg, if (is.matrix(x) && !is.null(rownames(x))) rownames(x) else NULL)
  } else if (kind == "model" && inherits(x, "htest")) {
    fact("Test", x$method); fact("Data", x$data.name)
    if (!is.null(x$statistic)) fact(names(x$statistic) %||% "Statistic", number(x$statistic))
    if (!is.null(x$parameter)) fact(paste(names(x$parameter), collapse = ", ") %||% "Parameter", number(x$parameter))
    fact("p-value", format.pval(x$p.value, digits = 4))
    if (!is.null(x$conf.int)) fact(paste0(100 * attr(x$conf.int, "conf.level"), "% interval"), paste(number(x$conf.int), collapse = " – "))
    if (!is.null(x$estimate)) for (k in seq_along(x$estimate)) fact(names(x$estimate)[k] %||% "Estimate", number(x$estimate[k]))
    fact("Alternative", x$alternative)
    out$text <- printed(x, limits, "As R prints it")
  } else if (kind == "model") {
    fact("Formula", tryCatch(paste(deparse(stats::formula(x)), collapse = " "), error = function(e) NULL))
    if (is.list(x$family)) fact("Family", paste0(x$family$family, " (", x$family$link, " link)"))
    fact("Observations", tryCatch(stats::nobs(x), error = function(e) NULL))
    s <- tryCatch(summary(x), error = function(e) NULL)
    if (inherits(x, "lm") && !inherits(x, "glm") && is.list(s)) { fact("R²", number(s$r.squared)); fact("Adjusted R²", number(s$adj.r.squared)) }
    fact("AIC", tryCatch(number(stats::AIC(x)), error = function(e) NULL))
    fact("BIC", tryCatch(number(stats::BIC(x)), error = function(e) NULL))
    fact("Log-likelihood", tryCatch(number(as.numeric(stats::logLik(x))), error = function(e) NULL))
    if (is.numeric(x$deviance)) fact("Residual deviance", paste(number(x$deviance), "on", x$df.residual, "df"))
    if (is.numeric(x$null.deviance)) fact("Null deviance", paste(number(x$null.deviance), "on", x$df.null, "df"))
    co <- tryCatch(stats::coef(s), error = function(e) NULL)
    if (is.null(dim(co))) co <- tryCatch({ k <- stats::coef(x); if (is.numeric(k)) cbind(Estimate = k) else NULL }, error = function(e) NULL)
    if (!is.null(dim(co))) { co <- as.data.frame(co); co[] <- lapply(co, function(v) if (is.numeric(v)) signif(v, 4) else v); out$table <- table_page(co, msg, rownames(co), each = TRUE) }
    out$text <- printed(if (is.null(s)) x else s, limits, "As R prints its summary")
  } else if (kind == "value") {
    out$values <- list(total = 1, offset = 0, items = list(list(name = NULL, value = cells(x, limits$maxText))))
  } else if (kind == "vector") {
    # A one-way table (counts by value) is read as its named counts.
    counts <- inherits(x, "table")
    v <- if (length(dim(x)) == 1) stats::setNames(as.vector(x), names(x)) else x; missing <- sum(is.na(v))
    fact("Length", length(v)); if (missing) fact("Missing", missing)
    if (counts) fact("Total", sum(v, na.rm = TRUE))
    else if (is.numeric(v) && length(v) > 1 && missing < length(v)) {
      q <- stats::quantile(v, c(0, .5, 1), na.rm = TRUE, names = FALSE)
      fact("Min", number(q[1])); fact("Median", number(q[2])); fact("Mean", number(mean(v, na.rm = TRUE))); fact("Max", number(q[3])); if (length(v) > 2) fact("SD", number(stats::sd(v, na.rm = TRUE)))
    }
    if (is.factor(v)) fact("Levels", nlevels(v))
    # A categorical vector reads best as its counts.
    if ((is.factor(v) || is.character(v) || is.logical(v)) && length(v) > 1 && length(v) <= limits$maxSortRows) {
      counts <- sort(table(v, useNA = "ifany"), decreasing = TRUE)
      df <- data.frame(value = names(counts), count = as.integer(counts), check.names = FALSE, stringsAsFactors = FALSE)
      fact("Distinct", nrow(df))
      first <- msg; first$offset <- 0; first$sort <- NULL; first$filter <- NULL
      out$table <- table_page(df, first)
    }
    total <- length(v); offset <- min(msg$offset, max(0, total - 1)); at <- if (total) seq(offset + 1, min(total, offset + msg$limit)) else integer(0)
    labels <- names(v)
    out$values <- list(total = total, offset = offset, items = lapply(at, function(i) list(name = if (is.null(labels)) NULL else labels[i], value = cells(v[i], limits$maxCellChars))))
  } else if (kind == "function") {
    source <- attr(x, "srcref"); lines <- if (!is.null(source)) as.character(source) else deparse(x)
    fact("Arguments", clip(paste(deparse(base::args(x))[1], collapse = " "), 200))
    text <- paste(lines, collapse = "\n"); cut <- nchar(text, type = "bytes") > limits$maxText
    out$text <- list(label = "Code", text = if (cut) substr(text, 1, limits$maxText) else text, cut = cut)
  } else if (kind == "other") out$text <- printed(x, limits, "As R prints it")
  p <- parts(x)
  if (!is.null(p) && kind != "table" && length(p$names)) {
    # A list pages its parts; anything else shows its first parts beside what it pages.
    total <- length(p$names); offset <- if (kind == "list") min(msg$offset, max(0, total - 1)) else 0
    at <- seq(offset + 1, min(total, offset + if (kind == "list") msg$limit else limits$maxChildren))
    out$children <- list(total = total, offset = offset, items = lapply(at, function(i) { v <- p$get(i)
      list(index = i - 1, name = if (nzchar(p$names[i])) p$names[i] else paste0("[[", i, "]]"), type = class(v)[1], size = size_of(v), summary = describe(v), expression = p$code(code, i)) }))
  }
  if (kind == "list" && is.null(out$children)) out$text <- printed(x, limits, "As R prints it")
  out$facts <- facts
  out
}
`%||%` <- function(a, b) if (is.null(a) || !length(a) || identical(a, "")) b else a
bytes_text <- function(n) if (n >= 1024^3) sprintf("%.1f GB", n / 1024^3) else sprintf("%.1f MB", n / 1024^2)
forked <- FALSE
inspect <- function(msg) {
  reply <- function(x) emit(c(list(id = msg$id, kind = "inspected"), x))
  # A value that draws when printed (a ggplot) draws on a device of the reading's own, so the
  # session's plot is unchanged. A reading asked for the picture (msg$picture) has that device
  # write a PNG file, and sends the page drawn last with its answer. Only a value that is
  # printed to be described draws: a value read by its parts is not printed for a picture.
  # Cairo draws without the window system, which a forked copy of the session must not touch on
  # macOS (R's own PNG device there ends the copy): the copy draws a picture with Cairo or none.
  before <- grDevices::dev.cur(); shot <- NULL; cairo <- isTRUE(msg$picture) && isTRUE(capabilities("cairo"))
  if (isTRUE(msg$picture) && (cairo || !forked)) {
    shot <- tempfile("rho-reading-", fileext = ".png")
    opened <- tryCatch(if (cairo) grDevices::png(shot, width = 7, height = 5, units = "in", res = 144, type = "cairo") else grDevices::png(shot, width = 7, height = 5, units = "in", res = 144), error = function(e) e)
    if (inherits(opened, "error")) shot <- NULL
  }
  if (is.null(shot)) grDevices::pdf(NULL)
  mine <- grDevices::dev.cur()
  on.exit({ own_devices <<- FALSE; if (mine %in% grDevices::dev.list()) grDevices::dev.off(mine); if (before %in% grDevices::dev.list()) grDevices::dev.set(before); if (!is.null(shot)) unlink(shot) }, add = TRUE)
  tryCatch({
    if (!exists(msg$name, envir = globalenv(), inherits = FALSE)) return(reply(list(state = "missing", problem = paste(msg$name, "is not in the session."))))
    x <- get(msg$name, envir = globalenv(), inherits = FALSE); code <- sym(msg$name); trail <- list()
    for (step in unlist(msg$path)) {
      p <- parts(x)
      if (is.null(p) || step + 1 > length(p$names)) return(reply(list(state = "missing", problem = paste("That part is no longer in", code))))
      i <- step + 1; x <- p$get(i); code <- p$code(code, i)
      trail[[length(trail) + 1]] <- list(index = step, name = if (nzchar(p$names[i])) p$names[i] else paste0("[[", i, "]]"))
    }
    object <- suppressWarnings(suppressMessages(describe_value(x, msg, msg$name, code, trail)))
    if (isTRUE(msg$picture) && is.null(shot) && forked && !is.null(object$text) && !nzchar(object$text$text)) object$pictureProblem <- "What it draws shows when the cell ends: a picture read while a cell runs needs R's Cairo graphics, which this R does not have."
    if (!is.null(shot)) {
      # The device writes its file when it closes, and none when nothing was drawn on it.
      grDevices::dev.off(mine)
      bytes <- if (file.exists(shot)) file.info(shot)$size else 0
      if (bytes > msg$limits$maxPicture) object$pictureProblem <- sprintf("Its drawing takes %s as a picture, more than the %s a reading keeps.", bytes_text(bytes), bytes_text(msg$limits$maxPicture))
      else if (bytes > 0) object$picture <- list(data = jsonlite::base64_enc(readBin(shot, "raw", bytes)), width = 1008, height = 720)
    }
    # When inspecting a plot variable (e.g. a ggplot2/patchwork object) in an idle local session,
    # also describe its bound marks via loaded figure extensions so Variables -> ObjectView can
    # render a live interactive figure with hover, brushing, Table linking and Agent selection.
    if (isTRUE(msg$picture) && !isTRUE(msg$skipFigure) && !forked && !is.null(object$picture) && length(extensions) > 0L) {
      fig_file <- tempfile("rho-inspect-", fileext = ".figure.json")
      own_devices <<- TRUE
      described <- NULL
      for (env in extensions) {
        if (!is.function(env$describe_page)) next
        described <- tryCatch(env$describe_page(x, shot %||% fig_file, 7, 5, into = fig_file), error = function(e) list(problem = conditionMessage(e)))
        if (!is.null(described)) break
      }
      own_devices <<- FALSE
      if (!is.null(described$problem)) {
        object$figureProblem <- as.character(described$problem)[1]
        unlink(fig_file)
      } else if (!is.null(described) && file.exists(fig_file)) {
        object$figureFile <- fig_file
        object$figure <- Filter(Negate(is.null), list(describer = described$describer, marks = described$marks, bound = described$bound))
      } else {
        unlink(fig_file)
      }
    }
    reply(list(state = "shown", object = object))
  }, interrupt = function(e) reply(list(state = "timeout", problem = "Reading the value took too long and was stopped.")),
     error = function(e) reply(list(state = "failed", problem = conditionMessage(e))))
}

# Reading a value while a cell runs. This process runs one thing at a time, so when a cell
# starts it forks a copy of itself (msg$fork, on Unix): the operating system shares the
# session's memory with the copy, and only the pages either of them changes afterwards are held
# twice. The copy holds every value as it was when the cell started. It runs nothing of the
# cell, prints nothing, lets go of the session's output and answers, and is not among the
# session's own parallel children (children(), mccollect()). A reading is left for it as a file
# in the cell's folder, q-ID.json, and it answers in a-ID.json. It ends when the session ends the
# cell, which renames that folder away, or when the session is gone.
# Memory is what this protects: the cell may come to hold again what it changes of what the
# session held when it started. A session whose values take more than msg$fork$maxBytes, by R's
# own count after a collection of what is new, is not forked, and the folder's state.json says
# so; a reading then waits for the cell as it did before.
put_json <- function(file, x) {
  tmp <- paste0(file, ".tmp")
  ok <- tryCatch({ writeLines(jsonlite::toJSON(x, auto_unbox = TRUE, null = "null", digits = NA, force = TRUE), tmp, useBytes = TRUE); suppressWarnings(file.rename(tmp, file)) }, error = function(e) FALSE, warning = function(w) FALSE)
  isTRUE(ok)
}
keep_fork <- function(msg) {
  s <- msg$fork
  if (is.null(s) || .Platform$OS.type != "unix" || !requireNamespace("parallel", quietly = TRUE)) return(NULL)
  box <- file.path(s$dir, msg$id)
  if (!dir.create(box, showWarnings = FALSE)) return(NULL)
  none <- function(problem, ...) put_json(file.path(box, "state.json"), list(state = "none", problem = problem, ...))
  held <- tryCatch(sum(gc(full = FALSE)[, 2]) * 1024^2, error = function(e) NA_real_)
  if (is.na(held)) none("What the session's values take could not be measured, so the session is not copied for reading while a cell runs.")
  else if (held > s$maxBytes) none(sprintf("The session's values take %s, more than the %s up to which the session is copied for reading while a cell runs.", bytes_text(held), bytes_text(s$maxBytes)), held = held)
  else {
    session <- Sys.getpid()
    tryCatch(parallel::mcparallel(serve_fork(box, session, held), mc.set.seed = FALSE, silent = TRUE, detached = TRUE),
      error = function(e) none(paste0("The session could not be copied for reading while the cell runs: ", conditionMessage(e))))
  }
  box
}
drop_fork <- function(box) {
  if (is.null(box)) return(invisible())
  # Renamed first: the copy and the reader stop finding the folder at once, and nothing new lands in it.
  ended <- paste0(box, ".ended")
  unlink(if (suppressWarnings(file.rename(box, ended))) ended else box, recursive = TRUE)
}
# Runs in the copy only.
serve_fork <- function(box, session, held) {
  ns <- asNamespace("parallel")
  try(ns$closeStderr(TRUE), silent = TRUE)
  try(close(answers), silent = TRUE)
  try(ns$closeFD(3L), silent = TRUE)
  said <- NULL; forked <<- TRUE
  emit <<- function(x) said <<- x
  say <<- function(x) invisible()
  here <- function() dir.exists(box) && isTRUE(tools::pskill(session, 0L))
  if (!put_json(file.path(box, "state.json"), list(state = "ready", pid = Sys.getpid(), held = held))) return(invisible())
  one <- function(file) {
    msg <- tryCatch(jsonlite::fromJSON(paste(readLines(file, warn = FALSE), collapse = "\n"), simplifyVector = FALSE), error = function(e) NULL)
    if (is.null(msg)) return(unlink(file))
    said <<- NULL
    tryCatch(inspect(msg), error = function(e) NULL, interrupt = function(e) NULL)
    if (is.null(said) || identical(said$state, "timeout")) {
      # Interrupted. The reader takes its question back before it interrupts a reading that took
      # too long. An interrupt with the question still there was for the cell: it is read again.
      if (file.exists(file)) return(invisible())
      said <<- list(id = msg$id, kind = "inspected", state = "timeout", problem = "Reading the value took too long and was stopped.")
    }
    put_json(file.path(box, paste0("a-", msg$id, ".json")), said); unlink(file)
  }
  again <- function(e) Sys.sleep(0.05)
  repeat {
    tryCatch({
      if (!here()) break
      asked <- list.files(box, pattern = "^q-.*[.]json$", full.names = TRUE)
      for (file in asked) one(file)
      if (!length(asked)) Sys.sleep(0.05)
    }, interrupt = again, error = again)
  }
}

# The names that may follow a line being typed, as R's own completion gives them at the console
# (utils): the session's values and the names of attached packages, a value's parts after $ or @,
# a package's names after ::, a call's arguments, and files inside quotes. Two more that the
# console lacks: the names of a session's value inside the quotes of a subscript (de[["lo), and
# the installed packages inside library() and its kin. A value named before $ is read, as the
# console reads it; a call is not run. Each name is given without what was typed before it (df$
# or stats::), with how many characters of the line it replaces (back).
keywords <- c("if", "else", "repeat", "while", "function", "for", "next", "break", "in", "TRUE", "FALSE", "NULL", "NA", "Inf", "NaN", "NA_integer_", "NA_real_", "NA_character_", "NA_complex_")
complete <- function(msg) {
  reply <- function(x) emit(c(list(id = msg$id, kind = "completed"), x))
  tryCatch({
    u <- asNamespace("utils"); line <- msg$line; most <- msg$maxItems %||% 200L
    listed <- function(names, typed, type) {
      names <- names[startsWith(names, typed)]; shown <- utils::head(names, most)
      reply(list(state = "shown", back = nchar(typed), omitted = length(names) - length(shown), items = lapply(shown, function(n) list(label = n, type = type))))
    }
    held <- regmatches(line, regexec("([A-Za-z.][A-Za-z0-9._]*)\\s*\\[\\[?[^]\"']*[\"']([^\"']*)$", line))[[1]]
    if (length(held) && exists(held[2], envir = globalenv(), inherits = FALSE)) {
      x <- get(held[2], envir = globalenv(), inherits = FALSE)
      names <- if (length(dim(x)) == 2L) colnames(x) else names(x)
      if (is.character(names) && length(names)) return(listed(unique(names[nzchar(names)]), held[3], "property"))
    }
    attached <- regmatches(line, regexec("(?:library|require|requireNamespace|loadNamespace)\\(\\s*[\"']?([A-Za-z0-9.]*)$", line, perl = TRUE))[[1]]
    if (length(attached)) return(listed(sort(unique(.packages(all.available = TRUE))), attached[2], "name"))
    found <- character(); token <- ""; file <- FALSE
    # What a value's own code prints while it is read stays out of the session's output.
    invisible(utils::capture.output(suppressMessages(suppressWarnings({
      u$.assignLinebuffer(line); u$.assignEnd(nchar(line)); u$.guessTokenFromLine(); u$.completeToken()
      token <- u$.CompletionEnv[["token"]] %||% ""; file <- isTRUE(tryCatch(u$isInsideQuotes(), error = function(e) FALSE))
      found <- unique(u$.retrieveCompletions())
    }))))
    found <- found[!is.na(found) & nzchar(found)]
    # What was typed before the name: up to the last $, @ or ::, or a file's folder.
    cut <- regmatches(token, regexpr(if (file) "^.*/" else "^.*(\\$|@|:::?)", token))
    head <- if (length(cut) && all(startsWith(found, cut))) cut else ""
    names <- substring(found, nchar(head) + 1L); names <- names[nzchar(names)]
    part <- if (file) "file" else if (nzchar(head)) (if (grepl(":$", head)) "name" else "property") else ""
    type <- function(n) {
      if (nzchar(part)) return(part)
      if (endsWith(n, "=")) return("argument")
      if (endsWith(n, "::")) return("name")
      if (n %in% keywords) return("keyword")
      if (!exists(n, envir = globalenv(), inherits = FALSE)) return("name")
      if (is.function(get(n, envir = globalenv(), inherits = FALSE))) "function" else "variable"
    }
    shown <- utils::head(names, most)
    reply(list(state = "shown", back = nchar(token) - nchar(head), omitted = length(names) - length(shown),
      # A part whose name is not one R reads as written is given in backticks.
      items = lapply(shown, function(n) list(label = if (identical(part, "property")) sym(n) else sub("=$", "", n), type = type(n)))))
  }, interrupt = function(e) reply(list(state = "timeout", problem = "Completing the line took too long and was stopped.")),
     error = function(e) reply(list(state = "failed", problem = conditionMessage(e))))
}

# Saving and restoring the session's values across stops and restarts. Connections and external
# pointers cannot cross into a new R process (save() turns externalptr into a nil pointer), except
# data.table's own .internal.selfref, which setalloccol() rebuilds. Values are ordered smallest
# first so one huge matrix never crowds out the smaller tables, fits and parameters beside it.
base_packages <- c("base", "methods", "datasets", "utils", "grDevices", "graphics", "stats")
has_external_handle <- function(x, depth = 0L) {
  if (depth > 6L) return(FALSE)
  if (typeof(x) == "externalptr" || inherits(x, "connection")) return(TRUE)
  at <- attributes(x)
  if (!is.null(at)) {
    for (an in setdiff(names(at), c(".internal.selfref", "class", "names", "row.names", "dim", "dimnames", "levels", "srcref"))) {
      if (has_external_handle(at[[an]], depth + 1L)) return(TRUE)
    }
  }
  if (isS4(x)) {
    for (sn in methods::slotNames(x)) {
      sv <- tryCatch(methods::slot(x, sn), error = function(e) NULL)
      if (!is.null(sv) && has_external_handle(sv, depth + 1L)) return(TRUE)
    }
  } else if (is.list(x)) {
    for (el in utils::head(x, 64L)) if (has_external_handle(el, depth + 1L)) return(TRUE)
  }
  FALSE
}
item_of <- function(n) {
  x <- primed(get(n, envir = globalenv(), inherits = FALSE))
  d <- dim(x)
  list(name = n, type = class(x)[1],
       size = if (!is.null(d)) paste(d, collapse = " × ") else if (is.function(x) || is.environment(x)) "" else as.character(length(x)),
       bytes = as.numeric(utils::object.size(x)), summary = describe(x))
}
save_checkpoint <- function(msg) {
  reply <- function(x) emit(c(list(id = msg$id, kind = "checkpointed"), x))
  tryCatch({
    dir.create(msg$dir, recursive = TRUE, showWarnings = FALSE)
    all_names <- ls(globalenv())
    max_bytes <- as.numeric(msg$maxBytes %||% (512 * 1024^2))
    max_obj <- as.numeric(msg$maxObjectBytes %||% max_bytes)
    most <- as.integer(msg$maxVariables %||% 200L)
    infos <- lapply(all_names, item_of)
    order_idx <- order(vapply(infos, function(v) v$bytes, 0))
    kept_names <- character(); kept_items <- list(); skipped <- list(); used <- 0
    for (idx in order_idx) {
      info <- infos[[idx]]; n <- info$name; x <- get(n, envir = globalenv(), inherits = FALSE)
      if (tryCatch(has_external_handle(x), error = function(e) FALSE)) {
        skipped[[length(skipped) + 1L]] <- c(info, list(reason = "external-handle", problem = "Holds an external connection or pointer that cannot move to a new process."))
      } else if (info$bytes > max_obj || used + info$bytes > max_bytes) {
        skipped[[length(skipped) + 1L]] <- c(info, list(reason = "exceeds-budget", problem = sprintf("Takes %s, past the checkpoint limit (%s).", bytes_text(info$bytes), bytes_text(min(max_obj, max_bytes)))))
      } else {
        kept_names <- c(kept_names, n); kept_items[[length(kept_items) + 1L]] <- info; used <- used + info$bytes
      }
    }
    if (length(kept_items) > 1L) kept_items <- kept_items[order(vapply(kept_items, function(v) v$name, ""))]
    target <- file.path(msg$dir, "env.RData"); tmp <- paste0(target, ".tmp")
    disk_bytes <- 0
    if (length(kept_names)) {
      save(list = kept_names, file = tmp, envir = globalenv(), compress = used <= 8 * 1024^2)
      if (!suppressWarnings(file.rename(tmp, target))) stop("Could not move checkpoint file into place.")
      disk_bytes <- as.numeric(file.info(target)$size)
    } else if (file.exists(target)) unlink(target)
    pkgs <- setdiff(rev(.packages()), base_packages)
    reply(list(ok = TRUE, bytes = disk_bytes, packages = strings(pkgs),
      variables = utils::head(kept_items, most), variablesOmitted = max(0L, length(kept_items) - most),
      skipped = utils::head(skipped, most)))
  }, interrupt = function(e) reply(list(ok = FALSE, problem = "Saving the checkpoint was interrupted.")),
     error = function(e) reply(list(ok = FALSE, problem = conditionMessage(e))))
}
restore_checkpoint <- function(msg) {
  reply <- function(x) emit(c(list(id = msg$id, kind = "restored"), x))
  tryCatch({
    missing_pkgs <- character()
    for (pkg in as.character(unlist(msg$packages))) {
      if (!nzchar(pkg)) next
      ok <- tryCatch({ invisible(utils::capture.output(suppressPackageStartupMessages(suppressWarnings(library(pkg, character.only = TRUE, quietly = TRUE))))); TRUE }, error = function(e) FALSE)
      if (!ok) missing_pkgs <- c(missing_pkgs, pkg)
    }
    target <- file.path(msg$dir, "env.RData")
    if ((msg$expectedCount %||% 0) > 0 && !file.exists(target)) stop("Missing R checkpoint.")
    if (file.exists(target)) {
      if (isTRUE(nzchar(Sys.readlink(target), keepNA = TRUE)) || file.info(target)$size != msg$expectedBytes)
        stop("Invalid R checkpoint file.")
      loaded <- load(target, envir = globalenv())
      if (length(loaded) != (msg$expectedCount %||% length(loaded)) ||
          !all(unlist(msg$expectedNames) %in% loaded)) stop("R checkpoint contents differ from the manifest.")
      if ("data.table" %in% loadedNamespaces()) {
        for (nm in loaded) {
          obj <- get0(nm, envir = globalenv(), inherits = FALSE)
          if (inherits(obj, "data.table")) tryCatch(assign(nm, data.table::setalloccol(obj), envir = globalenv()), error = function(e) NULL)
        }
      }
    }
    reply(list(ok = TRUE, variables = variables(as.integer(msg$maxVariables %||% 200L)), missingPackages = strings(missing_pkgs)))
  }, interrupt = function(e) reply(list(ok = FALSE, problem = "Restoring the checkpoint was interrupted.")),
     error = function(e) reply(list(ok = FALSE, problem = conditionMessage(e))))
}

emit(list(kind = "ready", version = R.version.string, executable = file.path(R.home("bin"), if (.Platform$OS.type == "windows") "Rscript.exe" else "Rscript"), pid = Sys.getpid(), host = Sys.info()[["nodename"]], folder = getwd(), variables = variables(200)))
repeat {
  line <- tryCatch(readLines(input, n = 1), interrupt = function(e) NA)
  if (identical(line, NA)) next
  if (length(line) == 0) break
  msg <- jsonlite::fromJSON(line, simplifyVector = FALSE)
  if (identical(msg$op, "run")) tryCatch(run(msg), interrupt = function(e) say(list(id = msg$id, kind = "done", ok = FALSE, interrupted = TRUE, variables = variables(msg$maxVariables))))
  if (identical(msg$op, "complete")) complete(msg)
  if (identical(msg$op, "inspect")) tryCatch(inspect(msg), interrupt = function(e) emit(list(id = msg$id, kind = "inspected", state = "timeout", problem = "Reading the value took too long and was stopped.")))
  if (identical(msg$op, "checkpoint")) save_checkpoint(msg)
  if (identical(msg$op, "restore")) restore_checkpoint(msg)
}
})
