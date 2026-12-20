import { requireThat } from '@rho-workspace/plugin-contracts';
import { packageSelection } from './package-observation.js';
import { childMonitor } from './child-observation.js';
import { publicSettingPattern } from './contract.js';

export const observerLimits = {
  maxObservationBytes: 8 * 1024 * 1024, maxObservationFileBytes: 1024 * 1024, maxObservations: 32,
};

// Executed only inside the fresh, explicitly selected Rscript process. The
// script stays at top level, so assignments, commandArgs and its own stdout
// keep working. Tracing Rscript descendants is a separate, explicit choice.
export function observedScript(script: string, options: any, args: unknown[], limits: Partial<typeof observerLimits>) {
  const names = options?.publicSettings;
  requireThat(Array.isArray(names) && names.length <= 8 && new Set(names).size === names.length &&
    names.every(s => typeof s === 'string' && new RegExp(publicSettingPattern).test(s)),
    'invalid', 'Select up to eight distinct public setting names.');
  requireThat(options.followRscript === undefined || typeof options.followRscript === 'boolean',
    'invalid', 'followRscript must be a boolean.');
  const packages = packageSelection(options);
  const resources = args.flatMap((a, i) => typeof a === 'string' ? [] : [i + 1]);
  function bound(key: keyof typeof observerLimits) {
    const maximum = observerLimits[key], n = limits[key] ?? maximum;
    requireThat(Number.isSafeInteger(n) && n >= 0 && n <= maximum, 'invalid', 'Invalid run observation limit.', { key, maximum });
    return String(n);
  }
  const prelude = (options.followRscript ? childMonitor(setup(true), !!packages) : monitor).replace('RESOURCE_POSITIONS', resources.join(','))
    .replace('READ_BUDGET', bound('maxObservationBytes')).replaceAll('FILE_LIMIT', bound('maxObservationFileBytes'))
    .replaceAll('EVENT_LIMIT', bound('maxObservations'))
    .replace('PACKAGE_WATCHES', packages?.watches ?? '')
    .replace('PUBLIC_NAMES', names.map(n => JSON.stringify(n)).join(','));
  // Stable framing lets offline consumers recover the original script even
  // when this plugin is unavailable or has since changed its implementation.
  const mode = options.followRscript ? '# rho-children-v1\n' : '';
  return '# rho-observer-v1\n' + mode + (packages?.marker ?? '') + prelude + '\n# rho-script-v1\n' + script + '\n# rho-finish-v1\n' + finish;
}

const finish = 'base::tryCatch(base::get(".rho_finish", base::as.environment("rho:observe"))(), error=function(e) NULL)';

// One terminal line of bounded triples. No raw environment values, child
// arguments, absolute paths or diagnostics from the observer enter it.
function setup(follow: boolean) {
  return String.raw`  root <- normalizePath(".", winslash="/")
  argv <- commandArgs(TRUE)
  positions <- c(RESOURCE_POSITIONS)
  selected <- c(PUBLIC_NAMES)
  events <- list()
  partial <- FALSE
  remaining <- ${follow ? 'budget' : 'READ_BUDGET'}
  skip <- function() { partial <<- TRUE; NULL }
  probe <- function(expr) tryCatch(suppressWarnings(expr), error=function(e) skip())
  emit <- function(kind, name, value) {
    key <- paste(kind, name, sep="${follow ? '\\t' : '/'}")
    record <- c(kind, name, unname(value))
    if (!is.null(events[[key]])) {
      if (!identical(record, events[[key]])) {
        events[[key]] <<- NA_character_
        skip()
      }
    } else if (length(events) < EVENT_LIMIT) events[[key]] <<- record else skip()
    invisible(NULL)
  }
  one <- function(s) is.character(s) && length(s)==1L && !is.na(s)
  stamp <- function(file, input=FALSE) probe({
    if (!one(file) || !nzchar(file)) return(skip())
    if (.Platform$OS.type!="windows" && grepl("\\",file,fixed=TRUE)) return(skip())
    full <- chartr("\\", "/", file)
    if (!grepl("^(/|[A-Za-z]:/)", full)) full <- file.path(getwd(), sub("^[.]/","",full))
    if (!startsWith(full,paste0(root,"/")) ||
        full != normalizePath(full,winslash="/",mustWork=TRUE)) return(skip())
    if (input) {
      slot <- positions[argv[positions+1L] == file]
      if (length(slot)!=1L) return(skip())
      name <- as.character(slot)
    } else {
      name <- substring(full,nchar(root)+2L)
      if (nchar(name, type="bytes")>256L ||
          !grepl("^[[:alnum:]_-][[:alnum:]_./-]*[.][Rr]$", name) ||
          grepl("(^|/)[.]|//", name)) return(skip())
    }
    size <- file.size(full)
    if (is.na(size) || size < 1 || size > min(FILE_LIMIT, remaining)) return(skip())
    remaining <<- remaining - size
    bytes <- readBin(full, "raw", n=size)
    if (length(bytes)!=size) return(skip())
    c(name,tools::sha256sum(bytes=bytes))
  })
  seen <- function(kind, file, before) probe({
    if (is.null(before) || !identical(before,stamp(file,kind=="input"))) return(skip())
    emit(kind,before[1L],before[2L])
  })
  settings <- function(x=NULL, ...) {
    result <- base::Sys.getenv(x,...)
    probe({
      if (one(x) && x %in% selected && one(result) && nchar(result,type="bytes")<=1024L &&
          identical(unname(result),base::Sys.getenv(x,unset=NA_character_))) {
        emit("setting",x,tools::sha256sum(bytes=charToRaw(enc2utf8(result))))
      }
    })
    result
  }`;
}

const monitor = String.raw`base::local({
${setup(false)}
  load <- function(file,local=FALSE,...) {
    if (isTRUE(local)) local <- parent.frame()
    if (missing(file)) return(base::source(local=local,...))
    before <- stamp(file)
    result <- base::source(file,local=local,...)
    seen("file",file,before)
    invisible(result)
  }
  csv <- function(file,...) {
    if (missing(file)) return(utils::read.csv(...))
    before <- stamp(file,TRUE)
    result <- utils::read.csv(file,...)
    seen("input",file,before)
    result
  }
  child <- function(command,args=character(),stdout="",stderr="",stdin="",input=NULL,env=character(),wait=TRUE,...) {
    path <- probe({
      if (one(command) && command %in% c("Rscript","Rscript.exe") && is.character(args) &&
          (length(args)==1L || (length(args)==2L && identical(args[1],"--vanilla")))) args[length(args)]
    })
    before <- if (one(path) && grepl("^[[:alnum:]_./][-[:alnum:]_./]*$",path)) stamp(path) else skip()
    result <- withVisible(base::system2(command,args,stdout,stderr,stdin,input,env,wait,...))
    ok <- if (is.character(result$value)) is.null(attr(result$value,"status")) else isTRUE(result$value==0L)
    if (ok && isTRUE(wait) && !is.null(before)) seen("child",path,before) else skip()
    if (result$visible) result$value else invisible(result$value)
  }
  finish <- function() {
    for (n in sort(setdiff(loadedNamespaces(), initial))) probe({
      if (grepl("^[A-Za-z][A-Za-z0-9.]{0,63}$",n))
        emit("package",n,as.character(getNamespaceVersion(n))) else skip()
    })
    facts <- unlist(events[lengths(events)==3L], use.names=FALSE)
    cat("\n",paste(c("RHO_OBSERVATION_V1",as.character(getRversion()),R.version$platform,
        as.integer(partial),facts),collapse="\t"),"\n",sep="")
  }
  probe(loadNamespace("tools"))
  initial <- loadedNamespaces()
  attach(list(source=load,read.csv=csv,system2=child,Sys.getenv=settings,.rho_finish=finish),
         name="rho:observe",warn.conflicts=FALSE)
}, envir=base::new.env(parent=base::baseenv()))`;
