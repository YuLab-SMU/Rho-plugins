import { canonical, digest, requireThat } from '@rho-workspace/plugin-contracts';
import { packageName, libraryName, functionName } from './contract.js';

type Selection = { name: string; libraries: string[]; functions: string[] };

export function packageSelection(options: any) {
  if (options.packages === undefined) return;
  const matches = (s: unknown, pattern: string) => typeof s === 'string' && new RegExp(pattern).test(s);
  const list = (a: unknown, pattern: string) => Array.isArray(a) && a.length > 0 && a.length <= 4 &&
    new Set(a).size === a.length && a.every(s => matches(s, pattern));
  const entries: Selection[] = options.packages;
  requireThat(options.followRscript === true && Array.isArray(entries) && entries.length > 0 && entries.length <= 4 &&
    entries.every(s => matches(s?.name, packageName) && list(s.libraries, libraryName) && list(s.functions, functionName)) &&
    new Set(entries.map(s => s.name)).size === entries.length,
    'invalid', 'Select distinct packages, project libraries and functions with followRscript.');
  const vector = (a: string[]) => 'c(' + a.map(v => JSON.stringify(v)).join(',') + ')';
  return {
    marker: '# rho-packages-v1 ' + digest(canonical(entries)) + '\n',
    watches: 'list(' + entries.map(p => JSON.stringify(p.name) + '=list(libs=' + vector(p.libraries) +
      ',fns=' + vector(p.functions) + ')').join(',') + ')',
  };
}

// Set hooks only for named exports of newly loaded project namespaces. No
// package discovery, argument evaluation or traversal of closure environments.
export const packageHooks = String.raw`
  watches <- PACKAGE_WATCHES
  loads <- 0L
  ownPackage <- function(pkg,ns) {
    dir <- getNamespaceInfo(ns,"path")
    if (!one(dir)) return(skip())
    if (.Platform$OS.type=="windows") dir <- chartr("\\","/",dir)
    choices <- file.path(root,watches[[pkg]]$libs,pkg)
    if (!(dir %in% choices) || !identical(dir,normalizePath(dir,winslash="/",mustWork=TRUE))) return(skip())
    dir
  }
  nativeStamp <- function(pkg,dir,info) probe({
    actual <- info[["path"]]
    if (.Platform$OS.type=="windows") actual <- chartr("\\","/",actual)
    expected <- file.path(dir,"libs",paste0(pkg,.Platform$dynlib.ext))
    if (one(.Platform$r_arch) && nzchar(.Platform$r_arch)) expected <- c(expected,file.path(dir,"libs",.Platform$r_arch,basename(expected)))
    if (!one(actual) || !actual %in% expected ||
        !identical(actual,normalizePath(actual,winslash="/",mustWork=TRUE)) ||
        !identical(getLoadedDLLs()[[pkg]][["path"]],info[["path"]])) return(skip())
    size <- file.size(actual)
    if (is.na(size) || size<1 || size>min(remaining,FILE_LIMIT)) return(skip())
    remaining <<- remaining-size
    bytes <- readBin(actual,"raw",n=size)
    if (length(bytes)!=size) return(skip())
    unname(tools::sha256sum(bytes=bytes))
  })
  syntaxStamp <- function(f) probe({
    # Exclude source references and environments. Never serialize a
    # captured object graph through a reference in a computed function.
    f <- utils::removeSource(f)
    syntax <- list(formals(f),body(f))
    limit <- min(remaining,FILE_LIMIT)
    if (as.numeric(utils::object.size(syntax))>limit) return(skip())
    bytes <- serialize(syntax,NULL,version=2,refhook=function(x) stop("unsupported reference"))
    if (length(bytes)>limit) return(skip())
    remaining <<- remaining-length(bytes)
    unname(tools::sha256sum(bytes=bytes))
  })
  watchExport <- function(pkg,ns,fn,activate) {
    force(fn)
    if (!(fn %in% getNamespaceExports(ns)) || !exists(fn,ns,inherits=FALSE) ||
        bindingIsActive(fn,ns)) return(skip())
    f <- get(fn,ns,inherits=FALSE)
    if (typeof(f)!="closure" || !identical(environment(f),ns) || isS4(f)) return(skip())
    visited <- FALSE
    enter <- function() probe({
      if (visited) return(invisible(NULL))
      visited <<- TRUE
      if (length(events)>=EVENT_LIMIT) return(skip())
      value <- syntaxStamp(f)
      if (!is.null(value) && isTRUE(activate())) emit("function",paste0(pkg,"::",fn),value)
    })
    suppressMessages(trace(fn,where=ns,print=FALSE,tracer=substitute(record(),list(record=enter))))
  }
  watchLoad <- function(pkg) {
    force(pkg)
    if (isNamespaceLoaded(pkg)) return(skip())
    setHook(packageEvent(pkg,"onLoad"), function(...) probe({
      if (loads>=8L || length(events)>=EVENT_LIMIT) return(skip())
      loads <<- loads+1L
      ns <- asNamespace(pkg)
      dir <- ownPackage(pkg,ns)
      if (is.null(dir)) return(NULL)
      # Pure R packages have no DLLs entry in their namespace.
      dlls <- tryCatch(getNamespaceInfo(ns,"DLLs"),error=function(e) list())
      if (length(setdiff(names(dlls),pkg))) skip()
      info <- dlls[[pkg]]
      if (is.null(info) && pkg %in% names(getLoadedDLLs())) skip()
      first <- if (!is.null(info)) nativeStamp(pkg,dir,info)
      active <- FALSE
      activate <- function() {
        if (active) return(TRUE)
        if (!identical(ns,asNamespace(pkg)) || !identical(dir,ownPackage(pkg,ns))) return(skip())
        active <<- TRUE
        notePackage(pkg)
        emit("library",pkg,basename(dirname(dir)))
        if (!is.null(first)) {
          if (identical(first,nativeStamp(pkg,dir,info))) emit("native",pkg,first) else skip()
        }
        TRUE
      }
      for (fn in watches[[pkg]]$fns) probe(watchExport(pkg,ns,fn,activate))
    }), action="append")
  }
  for (pkg in names(watches)) probe(watchLoad(pkg))
`;

// Never relay an unselected symbol or path, even from a malformed child.
export const packageReceipt = String.raw` else if (kind[1] %in% c("library","function","native")) {
        sym <- strsplit(name,"::",fixed=TRUE)[[1]]
        choice <- watches[[sym[1]]]
        if (is.null(choice)) return(skip())
        if (kind[1]=="library") {
          if (name!=sym[1] || !value %in% choice$libs) return(skip())
        } else if (!grepl("^[0-9a-f]{64}$",value) ||
                   (kind[1]=="native" && name!=sym[1]) ||
                   (kind[1]=="function" && !name %in% paste0(sym[1],"::",choice$fns))) return(skip())
      }`;

// A conflicting version or location cannot establish where a function came
// from. Drop incomplete groups while preserving unrelated evidence.
export const packageGroup = String.raw`
      if (parts[1] %in% c("library","native","function")) {
        pkg <- strsplit(event[2],"::",fixed=TRUE)[[1]][1]
        has <- function(type,id) length(events[[paste(paste(c(type,parts[-1]),collapse="@"),id,sep="\t")]])==3L
        if (!has("package",pkg) || !has("library",pkg) ||
            !any(vapply(paste0(pkg,"::",watches[[pkg]]$fns),function(sym) has("function",sym),TRUE))) {
          skip()
          next
        }
      }`;
