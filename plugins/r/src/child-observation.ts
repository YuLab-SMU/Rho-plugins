import { packageGroup, packageHooks, packageReceipt } from './package-observation.js';

// Only the explicit followRscript option changes tracing and child startup.
// The installer is self-contained so each child receives identical guards.
export function childMonitor(setup: string, packages: boolean) {
  return String.raw`base::local({
  install <- function(depth,channel,budget,launches) {
${setup}
  # Conflicting versions invalidate descendants of that route only. The
  # child entry precedes its descendants in each successful receipt.
  confirmed <- function() {
    parents <- character()
    facts <- list()
    for (event in events[lengths(events)==3L]) {
      parts <- strsplit(event[1],"@",fixed=TRUE)[[1]]
      if (length(parts)==2L && !parts[2] %in% parents) { skip(); next }${packages ? packageGroup : ''}
      if (parts[1]=="child")
        parents <- c(parents,paste(c(parts[-1],event[2]),collapse=">"))
      facts[[length(facts)+1L]] <- event
    }
    unlist(facts,use.names=FALSE)
  }
  notePackage <- function(n) {
    if (grepl("^[A-Za-z][A-Za-z0-9.]{0,63}$",n))
      emit("package",n,as.character(getNamespaceVersion(n))) else skip()
  }
  finish <- function() {
    for (n in sort(setdiff(loadedNamespaces(),initial))) probe(notePackage(n))
    facts <- confirmed()
    if (depth>0L) return(writeLines(paste(c(as.integer(partial),as.integer(remaining),launches,facts),collapse="\t"),channel))
    cat("\n",paste(c("RHO_OBSERVATION_V1",as.character(getRversion()),R.version$platform,
        as.integer(partial),facts),collapse="\t"),"\n",sep="")
  }
  probe(loadNamespace("tools"))
  initial <- loadedNamespaces()${packages ? packageHooks : ''}

  # Only pass bounded triples up the tree. Child stdout belongs to the caller.
  # The temporary profile contains observer code, a temporary filename and
  # resource limits. Never copy parent arguments, options or environment.
  prepare <- function(command,args,wait,env,input) {
    path <- if (one(command) && command %in% c("Rscript","Rscript.exe") && is.character(args) &&
      (length(args)==1L || (length(args)==2L && identical(args[1],"--vanilla")))) unname(args[length(args)])
    if (!one(path) || !grepl("^[[:alnum:]_./][-[:alnum:]_./]*$",path) || !isTRUE(wait)) return(skip())
    before <- stamp(path)
    if (is.null(before)) return(NULL)
    record <- list(file=path,before=before)
    old <- Sys.getenv("R_PROFILE_USER",unset=NA_character_)
    if (length(args)!=2L || length(env) || !is.null(input) || !identical(getwd(),root) ||
        depth>=3L || launches<1L || length(events)>=EVENT_LIMIT || (!is.na(old) && nzchar(old))) {
      skip()
      return(record)
    }
    reserve <- file.size(path)
    if (remaining<reserve) { skip(); return(record) }
    # tempfile joins with a backslash on Windows even for a normalized
    # directory. Match the separator in collect without resolving a link.
    dir <- normalizePath(tempdir(),winslash="/",mustWork=TRUE)
    temporary <- function(prefix,ext="") file.path(dir,basename(tempfile(prefix,dir,ext)))
    profile <- temporary("rho-profile-",".R")
    receipt <- temporary("rho-facts-")
    allowance <- remaining - reserve
    invoke <- call("install",depth+1L,receipt,allowance,launches-1L)
    writeLines(c('base::local({', 'Sys.unsetenv("R_PROFILE_USER")', 'install <-',
      deparse(install),deparse(invoke), '}, envir=base::new.env(parent=base::baseenv()))'),profile)
    record$profile <- profile
    record$receipt <- receipt
    record$old <- old
    record$allowance <- allowance
    record$launches <- launches-1L
    # A missing receipt cannot refund an unknown amount of work.
    remaining <<- reserve
    launches <<- 0L
    if (!Sys.setenv(R_PROFILE_USER=profile)) { unlink(profile,expand=FALSE); return(skip()) }
    record
  }
  collect <- function(record,ok) {
    f <- record$receipt
    if (is.na(file.size(f)) || file.size(f)>40960 || !identical(f,normalizePath(f,winslash="/",mustWork=TRUE))) return(skip())
    bytes <- readBin(f,"raw",n=40961L)
    if (length(bytes)>40960L || !identical(bytes[length(bytes)],as.raw(10L))) return(skip())
    line <- sub("\r?\n$","",rawToChar(bytes))
    cells <- strsplit(line,"\t",fixed=TRUE)[[1]]
    if (length(cells)<3L || length(cells)>99L || length(cells)%%3L || grepl("[\r\n]",line) ||
        !all(grepl("^[0-9]+$",cells[1:3])) || !cells[1] %in% c("0","1")) return(skip())
    left <- as.numeric(cells[2]); count <- as.integer(cells[3])
    if (left>record$allowance || count>record$launches) return(skip())
    remaining <<- remaining + left
    launches <<- count
    if (cells[1]=="1") skip()
    if (!ok || length(cells)==3L) return(NULL)
    valid <- function(path) nchar(path,type="bytes")<=256L &&
      grepl("^[[:alnum:]_-][[:alnum:]_./-]*[.][Rr]$",path) && !grepl("(^|/)[.]|//",path)
    for (i in seq.int(4L,length(cells),3L)) {
      if (grepl("(@$|>$|>>)",cells[i])) return(skip())
      kind <- strsplit(cells[i],"@",fixed=TRUE)[[1]]
      name <- cells[i+1L]; value <- cells[i+2L]
      via <- c(record$before[1],if (length(kind)==2L) strsplit(kind[2],">",fixed=TRUE)[[1]])
      if (length(kind)>2L || length(via)+depth>3L || !all(vapply(via,valid,TRUE))) return(skip())
      if (kind[1]=="package") {
        if (!grepl("^[A-Za-z][A-Za-z0-9.]{0,63}$",name) || nchar(value)>64L ||
            !grepl("^[0-9]+([.-][0-9]+)+$",value)) return(skip())
      }${packages ? packageReceipt : ''} else if (!kind[1] %in% c("file","child") || !valid(name) ||
                 !grepl("^[0-9a-f]{64}$",value)) return(skip())
      emit(paste0(kind[1],"@",paste(via,collapse=">")),name,value)
    }
  }
  done <- function(record,result) {
    if (is.null(record)) return(skip())
    if (!is.null(record$profile)) {
      if (is.na(record$old)) Sys.unsetenv("R_PROFILE_USER") else Sys.setenv(R_PROFILE_USER=record$old)
      on.exit(unlink(c(record$receipt,record$profile),expand=FALSE))
    }
    ok <- if (is.character(result)) is.null(attr(result,"status")) else isTRUE(result==0L)
    stable <- ok && identical(record$before,stamp(record$file))
    if (stable) emit("child",record$before[1],record$before[2]) else skip()
    if (!is.null(record$receipt)) probe(collect(record,stable))
  }

  # source() clears on.exit after parsing. Sample at entry and at its
  # normal return only, and decline if this R has a different return site.
  bodySource <- body(base::source)
  if (identical(bodySource[[length(bodySource)]],quote(invisible(yy)))) {
    probe(suppressMessages(trace("source",where=baseenv(),print=FALSE,at=c(2L,length(bodySource)),
      tracer=substitute({
        if (!exists(".rhoSource",inherits=FALSE)) {
          .rhoSource <- if (missing(exprs) && !missing(file)) sampleFile(file)
        } else if (!is.null(.rhoSource)) {
          check(.rhoSource)
        }
      },list(sampleFile=stamp,check=function(s) seen("file",file.path(root,s[1]),s))))))
  } else skip()
  probe(suppressMessages(trace("unloadNamespace",where=baseenv(),print=FALSE,
    tracer=substitute(note(ns),list(note=function(ns) probe({
      n <- if (is.environment(ns)) getNamespaceName(ns) else ns
      if (one(n) && !n %in% initial && isNamespaceLoaded(n)) notePackage(n)
    }))))))
  probe(suppressMessages(trace("system2",where=baseenv(),print=FALSE,
    tracer=substitute({
      .rhoCall <- start(command,args,wait,env,input)
      if (!is.null(.rhoCall$profile)) args <- c("--no-site-file","--no-environ","--no-restore",
        if (.Platform$OS.type=="windows") "--no-Rconsole",.rhoCall$file)
    },list(start=function(...) probe(prepare(...)))),
    exit=substitute(end(.rhoCall,returnValue()),list(end=function(record,value) probe(done(record,value)))))))
  if (depth>0L) {
    # Default namespaces are attached after the startup profile.
    initial <- union(loadedNamespaces(),c(getOption("defaultPackages"),"compiler"))
    assign(".Last", function() probe(finish()), envir=globalenv())
  } else {
    # Only the parent has frozen CSV arguments. Route both spellings through
    # the same binding, and check the successful return before counting it.
    probe(suppressMessages(trace("read.csv",where=asNamespace("utils"),print=FALSE,
      tracer=substitute({ .rhoCSV <- if (!missing(file)) sampleFile(file,TRUE) },list(sampleFile=stamp)),
      exit=substitute({ if (!is.null(.rhoCSV) && !is.null(returnValue())) check("input",file,.rhoCSV) },list(check=seen)))))
    attach(list(read.csv=function(...) utils::read.csv(...),Sys.getenv=settings,.rho_finish=finish),
           name="rho:observe",warn.conflicts=FALSE)
  }
  }
  install(0L,NULL,READ_BUDGET,8L)
}, envir=base::new.env(parent=base::baseenv()))`;
}
