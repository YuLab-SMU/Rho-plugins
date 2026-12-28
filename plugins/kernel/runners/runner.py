# A live Python session for Rho. It reads one JSON request per line on stdin and answers on file
# descriptor 3, so what the person's code prints never mixes with the answers. Code runs in one
# namespace kept for the life of this process; a cell whose last statement is an expression shows
# that value, as a notebook does. Figures made with matplotlib are saved after each cell. An
# interrupt (SIGINT; on Windows a Ctrl+C or Ctrl+Break on the session's console) stops the cell
# that is running and leaves the session and its variables.
import ast, base64, functools, io, json, linecache, os, platform, re, signal, sys, tempfile, traceback, types

root = sys.argv[1]
os.chdir(root)
sys.path.insert(0, root)
answers = os.fdopen(3, 'w', buffering=1, encoding='utf-8', newline='\n')
if os.name == 'nt':
    # A session started without a window may inherit Ctrl+C turned off. Only Ctrl+C wakes a wait
    # such as time.sleep at once; Ctrl+Break is taken as an interrupt too, when the wait ends.
    import ctypes
    ctypes.windll.kernel32.SetConsoleCtrlHandler(None, False)
    signal.signal(signal.SIGBREAK, signal.default_int_handler)
real_out, real_err = sys.stdout, sys.stderr
# Let json.loads decode the UTF-8 request bytes independently of the pipe's locale.
# The person's code reads an empty input instead.
requests, sys.stdin = sys.stdin.buffer, io.StringIO('')

def emit(value):
    answers.write(json.dumps(value, ensure_ascii=False) + '\n')
    answers.flush()

class Stream:
    def __init__(self, cell, name): self.cell, self.name = cell, name
    def write(self, text):
        if text: emit({'id': self.cell, 'kind': self.name, 'text': text})
        return len(text)
    def flush(self): pass
    def isatty(self): return False

namespace = {'__name__': '__main__', '__builtins__': __builtins__}

def clip(text, n=160):
    text = ' '.join(str(text).split())
    return text if len(text) <= n else text[:n - 1] + '…'

# Modules, and classes and functions imported from elsewhere, are where values come from,
# not values; what a cell defines itself is listed.
def listed():
    imported = lambda v: (isinstance(v, type) or callable(v)) and getattr(v, '__module__', '__main__') != '__main__'
    return [k for k, v in namespace.items() if not k.startswith('_') and not isinstance(v, types.ModuleType) and not imported(v)]

def variables(most):
    names = listed()
    items = []
    for name in names[:most]:
        value = namespace[name]
        shape = getattr(value, 'shape', None)
        if isinstance(shape, tuple): size = ' × '.join(str(n) for n in shape)
        elif hasattr(value, '__len__') and not isinstance(value, (str, bytes, type)) and not callable(value):
            try: size = str(len(value))
            except Exception: size = ''
        else: size = ''
        try:
            usage = getattr(value, 'memory_usage', None)
            bytes_ = int(usage(deep=False).sum()) if callable(usage) and hasattr(value, 'columns') else int(getattr(value, 'nbytes', 0)) or sys.getsizeof(value)
        except Exception: bytes_ = 0
        try:
            if callable(value) and hasattr(value, '__name__'): summary = clip(value.__name__ + str(__import__('inspect').signature(value)))
            elif hasattr(value, 'columns'): summary = clip(', '.join(map(str, list(value.columns)[:12])))
            else: summary = clip(repr(value))
        except Exception: summary = ''
        items.append({'name': name, 'type': type(value).__name__, 'size': size, 'bytes': bytes_, 'summary': summary})
    return {'items': items, 'omitted': max(0, len(names) - most)}

# Plugins can describe what a figure draws (RHO_KERNEL_EXTENSIONS names their Python files). Each file
# runs in a namespace of its own; describe_figure() writes a record beside the figure's picture. One
# that fails to load is left out, and a figure no extension describes stays a picture.
extensions = []
for encoded in []:  # RHO_REMOTE_DESCRIBERS
    try:
        scope = {'__name__': 'rho_extension'}
        exec(compile(base64.b64decode(encoded), '<rho-figure>', 'exec'), scope)
        if callable(scope.get('describe_figure')): extensions.append(scope)
    except Exception: pass
for file in os.environ.get('RHO_KERNEL_EXTENSIONS', '').split(os.pathsep):
    if not file: continue
    try:
        with open(file, encoding='utf-8') as f: scope = {'__name__': 'rho_extension', '__file__': file}; exec(compile(f.read(), file, 'exec'), scope)
        if callable(scope.get('describe_figure')): extensions.append(scope)
    except Exception: pass

# The names the running cell's code assigns, then those it reads: a describer compares those tables
# first, a table the cell made before one it read.
cell_names = []
def describe(figure, into, **options):
    for scope in extensions:
        try: out = scope['describe_figure'](figure, into, namespace, prefer=cell_names, **options)
        except Exception as error: return {'problem': f'{type(error).__name__}: {error}'}
        if out is not None: return out
    return None

# A session on a server draws in its own temporary folder and sends each figure with its answer.
def save_figures(cell, folder, most, inline=False, max_bytes=0):
    plt = sys.modules.get('matplotlib.pyplot')
    if not plt: return
    for i, number in enumerate(plt.get_fignums()):
        figure = plt.figure(number)
        if i < most:
            file = os.path.join(folder or tempfile.gettempdir(), f'{cell}-{i + 1}.png')
            figure.savefig(file, dpi=144, bbox_inches='tight')
            w, h = figure.get_size_inches()
            plot = {'id': cell, 'kind': 'plot', 'file': file, 'width': int(w * 144), 'height': int(h * 144)}
            plot['names'] = [k for k, v in namespace.items() if v is figure and isinstance(k, str)][:200]
            if inline:
                with open(file, 'rb') as f: plot['data'] = base64.b64encode(f.read()).decode('ascii')
                os.remove(file)
            if extensions:
                record = file[:-4] + '.figure.json'
                described = describe(figure, record, bbox_inches='tight')
                if described and described.get('problem'): plot['figureProblem'] = str(described['problem'])[:500]
                elif described: plot['figure'] = described
                if inline and os.path.isfile(record):
                    try:
                        if os.path.getsize(record) <= max_bytes:
                            with open(record, 'rb') as f: plot['figureData'] = base64.b64encode(f.read()).decode('ascii')
                        else: plot['figureProblem'] = 'The remote figure exceeds maxFigureBytes.'
                    finally: os.remove(record)
            emit(plot)
    plt.close('all')

# Figures the code saved to files in the project (savefig): each is described as savefig wrote it,
# and named with its file when the cell ends, once the file is as the cell left it. A file saved twice
# keeps its last figure. Nothing is kept for a session on a server, or for a file outside the project.
saving = {'cell': None, 'folder': None, 'files': {}, 'most': 0}
# Track PdfPages only through its public constructor, page count and close.
# Describe each figure at save time, then identify the final file at cell end.
def watch_pdf(module):
    pages = module.PdfPages
    if getattr(pages.__init__, '_rho', False): return
    init, close = pages.__init__, pages.close
    @functools.wraps(init)
    def opened(self, filename, *args, **kwargs):
        init(self, filename, *args, **kwargs)
        if isinstance(filename, (str, os.PathLike)):
            self._rho_pages = {'path': os.path.realpath(filename), 'count': 0, 'closed': False}
    @functools.wraps(close)
    def closed(self, *args, **kwargs):
        result = close(self, *args, **kwargs)
        if hasattr(self, '_rho_pages'): self._rho_pages['closed'] = True
        return result
    opened._rho = True
    pages.__init__, pages.close = opened, closed

def saved_figure(figure, fname, kwargs):
    import matplotlib
    cell, folder, files = saving['cell'], saving['folder'], saving['files']
    if not cell or not folder: return
    pdf = getattr(fname, '_rho_pages', None)
    if pdf is not None:
        pdf['count'] = fname.get_pagecount()
        fname = pdf['path']
    if not isinstance(fname, (str, os.PathLike)): return
    full = os.path.realpath(os.path.join(os.getcwd(), os.fspath(fname)))
    # savefig adds the format's extension to a name that has none.
    fmt = kwargs.get('format') or matplotlib.rcParams['savefig.format']
    if not os.path.isfile(full) and os.path.isfile(f'{full}.{fmt}'): full = f'{full}.{fmt}'
    root = os.path.realpath(os.getcwd())
    if not full.startswith(root + os.sep) or full.startswith(os.path.realpath(folder) + os.sep) or not os.path.isfile(full): return
    page = pdf['count'] if pdf else None
    key = (full, page)
    # A new writer replacing the same file supersedes every page of the old writer.
    if not page or page == 1:
        for old in [k for k in files if k[0] == full]:
            pending = files.pop(old)[0]
            if os.path.isfile(pending): os.remove(pending)
    if key not in files and len(files) >= saving['most']: return
    saving['serial'] += 1
    pending = os.path.join(folder, f"{cell}-p{saving['serial']}.figure.json")
    bbox = kwargs.get('bbox_inches', matplotlib.rcParams['savefig.bbox'])
    options = {'bbox_inches': None if bbox == 'standard' else bbox, 'pad_inches': kwargs.get('pad_inches', matplotlib.rcParams['savefig.pad_inches'])}
    files[key] = (pending, describe(figure, pending, **options), pdf)

def watch_savefig(module):
    for scope in extensions:
        if callable(scope.get('watch_scatter')):
            try: scope['watch_scatter'](namespace)
            except Exception: pass
    Figure = getattr(module, 'Figure', None)
    if Figure is None or getattr(Figure.savefig, '_rho', False): return
    original = Figure.savefig
    @functools.wraps(original)
    def savefig(self, fname, *args, **kwargs):
        result = original(self, fname, *args, **kwargs)
        try: saved_figure(self, fname, kwargs)
        except Exception: pass
        return result
    savefig._rho = True
    Figure.savefig = savefig

# Runtime I/O observation during a cell: sys.addaudithook records CPython file opens in memory
# without calling any audited or logging function, while WatchRuntimeModules wraps native C/Rust
# tabular libraries (polars, pyarrow, duckdb, h5py) alongside matplotlib.figure.
_rho_cell_active = False
_rho_runtime_io = []

def _rho_note_io(target, how):
    if not _rho_cell_active or target is None or len(_rho_runtime_io) >= 512: return
    if isinstance(target, (list, tuple, set)):
        for item in target: _rho_note_io(item, how)
        return
    if hasattr(target, '__fspath__'):
        try: target = target.__fspath__()
        except Exception: return
    if isinstance(target, bytes):
        try: target = target.decode('utf-8', 'ignore')
        except Exception: return
    if isinstance(target, str) and target and target != ':memory:' and len(target) < 512:
        _rho_runtime_io.append((target, how))

def _rho_audit_hook(event, args):
    if not _rho_cell_active or len(_rho_runtime_io) >= 512: return
    if event == 'open' and len(args) >= 2:
        p, mode = args[0], args[1]
        if isinstance(p, int): return
        raw = p.__fspath__() if hasattr(p, '__fspath__') else p
        if isinstance(raw, bytes): raw = raw.decode('utf-8', 'ignore')
        if isinstance(raw, str) and raw and len(raw) < 512:
            m = str(mode or 'r')
            how = 'wrote' if ('w' in m or 'a' in m or 'x' in m or '+' in m) else 'read'
            _rho_runtime_io.append((raw, how))
    elif event in ('os.rename', 'os.replace') and len(args) >= 2:
        for idx, how in ((0, 'read'), (1, 'wrote')):
            p = args[idx]
            raw = p.__fspath__() if hasattr(p, '__fspath__') else p
            if isinstance(raw, bytes): raw = raw.decode('utf-8', 'ignore')
            if isinstance(raw, str) and raw and len(raw) < 512:
                _rho_runtime_io.append((raw, how))

try: sys.addaudithook(_rho_audit_hook)
except Exception: pass

def _rho_wrap_fn(owner, attr, arg_index, kw_names, how_fn):
    fn = getattr(owner, attr, None)
    if fn is None or not callable(fn) or getattr(fn, '_rho_io', False): return
    @functools.wraps(fn)
    def wrapped(*args, **kwargs):
        try:
            target = args[arg_index] if len(args) > arg_index else None
            if target is None:
                for k in kw_names:
                    if k in kwargs:
                        target = kwargs[k]; break
            if target is not None: _rho_note_io(target, how_fn(args, kwargs))
        except Exception: pass
        return fn(*args, **kwargs)
    wrapped._rho_io = True
    try: setattr(owner, attr, wrapped)
    except Exception: pass

def _rho_watch_io_module(name, module):
    if name == 'polars':
        for fn in ('read_csv', 'scan_csv', 'read_parquet', 'scan_parquet', 'read_ipc', 'scan_ipc', 'read_ndjson', 'scan_ndjson', 'read_json', 'read_excel', 'read_avro'):
            _rho_wrap_fn(module, fn, 0, ('source', 'file'), lambda a, kw: 'read')
        df_cls = getattr(module, 'DataFrame', None)
        if df_cls is not None:
            for fn in ('write_csv', 'write_parquet', 'write_ipc', 'write_ndjson', 'write_json', 'write_excel'):
                _rho_wrap_fn(df_cls, fn, 1, ('file', 'workbook'), lambda a, kw: 'wrote')
        lf_cls = getattr(module, 'LazyFrame', None)
        if lf_cls is not None:
            for fn in ('sink_parquet', 'sink_csv', 'sink_ipc', 'sink_ndjson'):
                _rho_wrap_fn(lf_cls, fn, 1, ('path',), lambda a, kw: 'wrote')
    elif name == 'pyarrow.parquet':
        for fn in ('read_table', 'read_pandas', 'ParquetFile'):
            _rho_wrap_fn(module, fn, 0, ('source',), lambda a, kw: 'read')
        _rho_wrap_fn(module, 'write_table', 1, ('where',), lambda a, kw: 'wrote')
        _rho_wrap_fn(module, 'write_to_dataset', 1, ('root_path',), lambda a, kw: 'wrote')
    elif name == 'pyarrow.feather':
        for fn in ('read_feather', 'read_table'):
            _rho_wrap_fn(module, fn, 0, ('source',), lambda a, kw: 'read')
        _rho_wrap_fn(module, 'write_feather', 1, ('dest',), lambda a, kw: 'wrote')
    elif name == 'pyarrow.csv':
        for fn in ('read_csv', 'open_csv'):
            _rho_wrap_fn(module, fn, 0, ('input_file',), lambda a, kw: 'read')
        _rho_wrap_fn(module, 'write_csv', 1, ('output_file',), lambda a, kw: 'wrote')
    elif name == 'duckdb':
        _rho_wrap_fn(module, 'connect', 0, ('database',), lambda a, kw: 'read')
        for fn in ('read_csv', 'read_parquet', 'read_json'):
            _rho_wrap_fn(module, fn, 0, ('path_or_buffer', 'name', 'file_globs'), lambda a, kw: 'read')
    elif name == 'h5py':
        file_cls = getattr(module, 'File', None)
        if file_cls is not None:
            _rho_wrap_fn(file_cls, '__init__', 1, ('name',), lambda a, kw: 'wrote' if any(c in str(a[2] if len(a) > 2 else kw.get('mode', 'r')) for c in ('w', 'a', 'x', '+')) else 'read')

_RHO_WATCHED_MODULES = {'matplotlib.figure', 'matplotlib.backends.backend_pdf', 'polars', 'pyarrow.parquet', 'pyarrow.feather', 'pyarrow.csv', 'duckdb', 'h5py'}

# matplotlib.figure and native tabular libraries are watched as they are first imported.
class WatchRuntimeModules:
    def find_spec(self, name, path=None, target=None):
        if name not in _RHO_WATCHED_MODULES: return None
        if name == 'matplotlib.figure' and not extensions: return None
        for finder in sys.meta_path:
            if finder is self or not hasattr(finder, 'find_spec'): continue
            spec = finder.find_spec(name, path, target)
            if spec is None: continue
            loader = spec.loader
            if loader is not None and hasattr(loader, 'exec_module'):
                run = loader.exec_module
                def exec_module(module, run=run, mod_name=name):
                    run(module)
                    try:
                        if mod_name == 'matplotlib.figure' and extensions: watch_savefig(module)
                        elif mod_name == 'matplotlib.backends.backend_pdf' and extensions: watch_pdf(module)
                        else: _rho_watch_io_module(mod_name, module)
                    except Exception: pass
                loader.exec_module = exec_module
            return spec
        return None
for _mod_name in list(_RHO_WATCHED_MODULES):
    if _mod_name in sys.modules:
        try:
            if _mod_name == 'matplotlib.figure' and extensions: watch_savefig(sys.modules[_mod_name])
            elif _mod_name != 'matplotlib.figure': _rho_watch_io_module(_mod_name, sys.modules[_mod_name])
        except Exception: pass
sys.meta_path.insert(0, WatchRuntimeModules())

def emit_saved(cell):
    root, k = os.path.realpath(os.getcwd()), 0
    for (full, page), (pending, described, pdf) in saving['files'].items():
        if pdf and not pdf['closed']: continue
        if not os.path.isfile(full): continue
        k += 1
        out = {'id': cell, 'kind': 'saved', 'path': os.path.relpath(full, root).replace(os.sep, '/'), 'number': k}
        if pdf: out.update(page=page, pages=pdf['count'])
        if described and described.get('problem'): out['figureProblem'] = str(described['problem'])[:500]
        elif described and os.path.isfile(pending):
            record = os.path.join(saving['folder'], f'{cell}-s{k}.figure.json')
            os.replace(pending, record)
            out['figure'] = dict(described, file=os.path.basename(record))
        emit(out)
    for pending, _, _ in saving['files'].values():
        if os.path.isfile(pending):
            try: os.remove(pending)
            except OSError: pass

# What a cell's code reads and assigns, from its parsed text before it runs: the names it loads,
# the names it binds (also through df[...] = or obj.attr =, def, class and import), and its
# strings. What a function, lambda or comprehension binds is its own, and so is a name the cell
# bound in an earlier statement. Nothing is run to find them.
def lineage_of(code):
    try: tree = ast.parse(code)
    except SyntaxError: return set(), [], []
    mentioned, assigned, strings = set(), [], []
    scopes = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
    # A name the cell bound in an earlier statement is its own when read again; a statement's
    # names are bound once it has run (a loop's target before its body).
    before, pending, keys = set(), [], set()
    def bind(name):
        assigned.append(name)
        if pending: pending[-1].add(name)
    def settle():
        before.update(pending[-1]); pending[-1].clear()
    def base(node):
        while isinstance(node, (ast.Attribute, ast.Subscript, ast.Starred)): node = node.value
        return node.id if isinstance(node, ast.Name) else None
    # The names a function, lambda, class or comprehension binds for itself: its arguments, its
    # loop targets and what it assigns, other than names it declares global.
    def own(scope):
        names, declared = set(), set()
        for node in ast.walk(scope):
            if isinstance(node, (ast.Global, ast.Nonlocal)): declared |= set(node.names)
            elif isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load): names.add(node.id)
            elif isinstance(node, ast.arg): names.add(node.arg)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node is not scope: names.add(node.name)
            elif isinstance(node, (ast.Import, ast.ImportFrom)): names |= {(a.asname or a.name).split('.')[0] for a in node.names}
        return names - declared
    def visit(node, local):
        if local is None and isinstance(node, ast.stmt):
            pending.append(set())
            statement(node)
            before.update(pending.pop())
        else: inner(node, local)
    def statement(node):
        if isinstance(node, (ast.For, ast.AsyncFor)):
            visit(node.iter, None); visit(node.target, None); settle()
            for child in node.body + node.orelse: visit(child, None)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items: visit(item, None)
            settle()
            for child in node.body: visit(child, None)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            if isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and node.target.id not in before: mentioned.add(node.target.id)
            if node.value is not None: visit(node.value, None)
            for target in node.targets if isinstance(node, ast.Assign) else [node.target]: visit(target, None)
        else: inner(node, None)
    # At the top level (local is None) names are the session's; within a scope only a mention of a
    # name the scope does not bind reads one. A comprehension's first iterable is read outside it.
    def inner(node, local):
        if isinstance(node, scopes):
            if local is None and isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): bind(node.name)
            within = (local or set()) | own(node)
            first = node.generators[0].iter if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)) else None
            if first is not None: visit(first, local)
            for child in ast.iter_child_nodes(node):
                if child is not getattr(node, 'generators', [None])[0]: visit(child, within)
                else:
                    for part in ast.iter_child_nodes(child):
                        if part is not first: visit(part, within)
            return
        if isinstance(node, ast.Name):
            if local is None and not isinstance(node.ctx, ast.Load): bind(node.id)
            elif isinstance(node.ctx, ast.Load) and node.id not in before and node.id not in (local or ()): mentioned.add(node.id)
        elif local is None and isinstance(node, (ast.Attribute, ast.Subscript)) and not isinstance(node.ctx, ast.Load):
            if base(node): bind(base(node))
        elif local is None and isinstance(node, (ast.Import, ast.ImportFrom)):
            for a in node.names: bind((a.asname or a.name).split('.')[0])
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in keys: strings.append(node.value)
        for child in ast.iter_child_nodes(node): visit(child, local)
    # A string that is a key or an index (d['trimmed'], df[['raw', 'clipkit']]) names a part, not a path.
    for node in ast.walk(tree):
        parts = node.keys if isinstance(node, ast.Dict) else [node.slice] if isinstance(node, ast.Subscript) else []
        for part in parts:
            for leaf in part.elts if isinstance(part, (ast.List, ast.Tuple)) else [part]:
                if isinstance(leaf, ast.Constant): keys.add(id(leaf))
    for node in tree.body: visit(node, None)
    return mentioned, list(dict.fromkeys(assigned)), list(dict.fromkeys(strings))

# The strings that name a place in the project, each as its project path, with the file's or
# folder's size and time before the cell. A path outside the project is not followed.
def stamp(path):
    try:
        info = os.stat(path)
        return ('folder', info.st_mtime_ns) if os.path.isdir(path) else (info.st_size, info.st_mtime_ns)
    except OSError: return None

# At most `most` strings are looked at; those that look like a file's path (a folder or an
# extension) come first, so a script's many labels do not crowd out the file it writes at its end.
def project_paths(strings, most=32):
    root, out = os.path.realpath(os.getcwd()), {}
    kept = [t for t in strings if 0 < len(t) < 512 and not any(c in t for c in '\n\r\t')]
    for text in sorted(kept, key=lambda t: not re.search(r'/|\.[A-Za-z][A-Za-z0-9]{0,7}$', t))[:most]:
        full = os.path.expanduser(text) if text.startswith(('/', '~')) else os.path.join(root, text)
        # The folder may not be there yet: one the cell makes before it writes into it.
        folder = os.path.realpath(os.path.dirname(full))
        full = os.path.normpath(os.path.join(folder, os.path.basename(full)))
        if full.startswith(root + os.sep): out[full[len(root) + 1:].replace(os.sep, '/')] = stamp(full)
    return out

# Each named file the cell left in place is one it read; one it made or changed is one it wrote.
# A folder ends in /: one whose entries changed was written to. A folder that holds another named
# path is left to that path.
def touched(before):
    out = []
    for path, was in before.items():
        now = stamp(os.path.join(os.getcwd(), path))
        if now is None: continue
        folder = now[0] == 'folder'
        if folder and any(other != path and other.startswith(path + '/') for other in before): continue
        out.append({'path': path + ('/' if folder else ''), 'how': 'read' if was == now else 'wrote'})
    return out

def observed_touched(before, runtime_events, plots_folder=None):
    root = os.path.realpath(os.getcwd())
    pfold = os.path.realpath(plots_folder) if plots_folder and os.path.exists(plots_folder) else None
    rt_map = {}
    for raw, how in runtime_events:
        try:
            cand = os.path.expanduser(raw) if raw.startswith(('/', '~')) else os.path.join(root, raw)
            if not os.path.exists(cand): continue
            full = os.path.realpath(cand)
            if not full.startswith(root + os.sep): continue
            if pfold and (full == pfold or full.startswith(pfold + os.sep)): continue
            rel = full[len(root) + 1:].replace(os.sep, '/')
            parts = rel.split('/')
            if any(part in ('.rho', '.git', '__pycache__', '..') for part in parts) or rel.endswith('.pyc'): continue
            if os.path.isdir(full): rel = rel.rstrip('/') + '/'
            if rt_map.get(rel) != 'wrote': rt_map[rel] = how
        except OSError: continue
    for path, was in before.items():
        now = stamp(os.path.join(os.getcwd(), path))
        if now is None: continue
        folder = now[0] == 'folder'
        if folder and any(other != path and other.startswith(path + '/') for other in before): continue
        key = path + ('/' if folder else '')
        if was != now: rt_map[key] = 'wrote'
    all_keys = list(rt_map.keys())
    out = []
    for key in all_keys:
        if len(out) >= 32: break
        if key.endswith('/') and any(other != key and other.startswith(key) for other in all_keys): continue
        out.append({'path': key, 'how': rt_map[key]})
    return out

def run(msg):
    global _rho_cell_active
    cell, ok, interrupted = msg['id'], True, False
    known = set(listed())
    mentioned, assigned, strings = lineage_of(msg['code'])
    files = project_paths(strings)
    # Each cell's code is kept under its own name, so a traceback shows the line that failed,
    # also inside a function an earlier cell defined.
    name = f"<cell {msg.get('number', '')}>"
    linecache.cache[name] = (len(msg['code']), None, msg['code'].splitlines(True), name)
    sys.stdout, sys.stderr = Stream(cell, 'stdout'), Stream(cell, 'stderr')
    if extensions and not msg.get('inline') and msg.get('plots'): saving.update(cell=cell, folder=msg['plots'], files={}, most=msg['maxPlots'], serial=0)
    cell_names[:] = list(assigned) + sorted(n for n in mentioned if n not in assigned)
    _rho_runtime_io.clear()
    _rho_cell_active = True
    try:
        if msg.get('notifyStart'):
            emit({'id': cell, 'kind': 'interruptible'})
        tree = ast.parse(msg['code'], name, 'exec')
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        exec(compile(tree, name, 'exec'), namespace)
        if last is not None:
            value = eval(compile(ast.Expression(last.value), name, 'eval'), namespace)
            if value is not None: emit({'id': cell, 'kind': 'stdout', 'text': repr(value) + '\n'})
    except KeyboardInterrupt:
        ok, interrupted = False, True
        emit({'id': cell, 'kind': 'error', 'text': 'Interrupted.'})
    except BaseException as error:
        ok = False
        frames = [f for f in traceback.extract_tb(error.__traceback__) if f.filename != __file__]
        text = ''.join(traceback.format_list(frames)) + ''.join(traceback.format_exception_only(type(error), error))
        emit({'id': cell, 'kind': 'error', 'text': 'Traceback (most recent call last):\n' + text if frames else text})
    finally:
        _rho_cell_active = False
        sys.stdout, sys.stderr = real_out, real_err
    rt_snapshot = list(_rho_runtime_io)
    _rho_runtime_io.clear()
    # The cell's own pictures are not files it saved.
    saving['cell'] = None
    try: save_figures(cell, msg['plots'], msg['maxPlots'], msg.get('inline', False), msg.get('maxFigureBytes', 0))
    except Exception as error: emit({'id': cell, 'kind': 'stderr', 'text': f'The figures could not be saved: {error}\n'})
    if saving['files']:
        try: emit_saved(cell)
        except Exception: pass
    saving.update(cell=None, folder=None, files={}, most=0)
    emit({'id': cell, 'kind': 'done', 'ok': ok, 'interrupted': interrupted, 'variables': variables(msg['maxVariables']),
          'used': sorted(mentioned & known), 'assigned': assigned, 'files': touched(files),
          'observedFiles': observed_touched(files, rt_snapshot, msg.get('plots'))})

# Looking at a value without changing it: what kind of thing it is and its facts, a page of its
# rows, elements or parts, and the code that reaches each part. Nothing is printed and nothing is
# assigned in the session; a value's own repr may run for its printed form. Every list, page and
# text is cut at the limits the host sends.
def type_name(value):
    kind = type(value)
    return kind.__name__ if kind.__module__ in ('builtins', '__main__') else kind.__module__.split('.')[0] + '.' + kind.__name__

def size_of(value):
    shape = getattr(value, 'shape', None)
    if isinstance(shape, tuple): return ' × '.join(str(n) for n in shape)
    if hasattr(value, '__len__') and not isinstance(value, (str, bytes, type)) and not callable(value):
        try: return str(len(value))
        except Exception: return ''
    return ''

def bytes_of(value):
    try:
        usage = getattr(value, 'memory_usage', None)
        if callable(usage) and hasattr(value, 'columns'): return int(usage(deep=False).sum())
        return int(getattr(value, 'nbytes', 0)) or sys.getsizeof(value)
    except Exception: return 0

def summary_of(value):
    try:
        if callable(value) and hasattr(value, '__name__'): return clip(value.__name__ + str(__import__('inspect').signature(value)))
        if hasattr(value, 'columns'): return clip(', '.join(map(str, list(value.columns)[:12])))
        return clip(repr(value))
    except Exception: return ''

def cell_text(value, width):
    try:
        if value is None: return 'None'
        if isinstance(value, float): text = format(value, '.6g')
        else: text = str(value)
    except Exception: text = '<' + type(value).__name__ + '>'
    text = ' '.join(text.split()) if '\n' in text else text
    return text if len(text) <= width else text[:width - 1] + '…'

def number(value):
    try: return format(float(value), '.6g')
    except Exception: return str(value)

def column_summary(column, limits):
    pd = sys.modules.get('pandas')
    try:
        if pd is not None and pd.api.types.is_bool_dtype(column): return f'{int(column.sum())} True'
        if pd is not None and pd.api.types.is_numeric_dtype(column) and column.notna().any(): return f'{number(column.min())} – {number(column.max())}'
        if pd is not None and pd.api.types.is_datetime64_any_dtype(column) and column.notna().any(): return f'{column.min()} – {column.max()}'
        if str(column.dtype) == 'category': return f'{len(column.cat.categories)} categories'
        if len(column) <= limits['maxSortRows']: return f'{column.nunique(dropna=True)} distinct'
    except Exception: pass
    return ''

def table_page(frame, msg, labels=None):
    pd = sys.modules.get('pandas') or __import__('pandas')
    limits = msg['limits']
    if not isinstance(frame, pd.DataFrame): frame = pd.DataFrame(frame)
    n, total = frame.shape
    if labels is None: labels = [str(label) for label in frame.index]
    matched = list(range(n))
    filtered_by, filter_refused = None, None
    flt = msg.get('filter')
    if flt and isinstance(flt, dict):
        fcol = flt.get('column')
        fop = flt.get('op')
        fval = flt.get('value')
        if n > limits['maxSortRows']:
            filter_refused = f"Filtering takes at most {limits['maxSortRows']} rows."
        elif isinstance(fcol, int) and -1 <= fcol < total:
            series = pd.Series(labels) if fcol < 0 else frame.iloc[:, fcol].reset_index(drop=True)
            is_num = bool(pd.api.types.is_numeric_dtype(series)) and not pd.api.types.is_bool_dtype(series)
            is_bool = bool(pd.api.types.is_bool_dtype(series))
            if fop == 'isNull':
                if is_num or is_bool: mask = series.isna()
                else: mask = series.isna() | (series.astype(str).str.strip() == '')
            elif fop == 'contains':
                needle = '' if fval is None else str(fval).lower()
                mask = series.notna() & series.astype(str).str.lower().str.contains(needle, regex=False)
            elif fop == 'eq':
                if is_num:
                    try: target = float(fval)
                    except (TypeError, ValueError): target = None
                    mask = pd.Series([False] * n) if target is None else (series.notna() & (series == target))
                elif is_bool:
                    target = fval if isinstance(fval, bool) else str(fval).lower() == 'true'
                    mask = series.notna() & (series == target)
                else:
                    mask = series.notna() & (series.astype(str) == ('' if fval is None else str(fval)))
            elif fop in ('lt', 'gt'):
                numv = series if is_num else pd.to_numeric(series, errors='coerce')
                try: target = float(fval)
                except (TypeError, ValueError): target = None
                if target is None: mask = pd.Series([False] * n)
                else: mask = numv.notna() & ((numv < target) if fop == 'lt' else (numv > target))
            else:
                mask = pd.Series([True] * n)
            matched = [i for i, keep in enumerate(mask.tolist()) if bool(keep)]
            filtered_by = flt
    m = len(matched)
    order, sorted_, refused = None, None, None
    sort = msg.get('sort')
    if sort and isinstance(sort.get('column'), int) and -1 <= sort['column'] < total:
        if n > limits['maxSortRows']: refused = f"Sorting takes at most {limits['maxSortRows']} rows."
        elif m > 0:
            if sort['column'] < 0:
                order = sorted(matched, key=lambda idx: labels[idx], reverse=bool(sort.get('descending')))
            else:
                sub = frame.iloc[matched, sort['column']].reset_index(drop=True)
                rel = list(sub.sort_values(ascending=not sort.get('descending'), na_position='last', kind='mergesort').index)
                order = [matched[r] for r in rel]
            sorted_ = sort
        else:
            sorted_ = sort
    offset = min(msg['offset'], max(0, m - 1)) if m > 0 else 0
    positions = (order if order is not None else matched)[offset:offset + msg['limit']] if m > 0 else []
    positions = list(positions)
    page = frame.iloc[positions]
    columns = []
    for j in range(min(total, limits['maxColumns'])):
        column = frame.iloc[:, j]
        numeric = bool(pd.api.types.is_numeric_dtype(column)) and not pd.api.types.is_bool_dtype(column)
        values = ['NaN' if numeric and pd.isna(v) else cell_text(v, limits['maxCellChars']) for v in page.iloc[:, j].tolist()]
        columns.append({'name': str(frame.columns[j]), 'type': str(column.dtype), 'numeric': numeric, 'missing': int(column.isna().sum()), 'summary': column_summary(column, limits), 'values': values})
    return {'rows': n, 'filtered': m, 'columnsTotal': total, 'offset': offset, 'rowLabels': [labels[p] for p in positions], 'sort': sorted_, 'sortRefused': refused, 'filter': filtered_by, 'filterRefused': filter_refused, 'columns': columns}

def parts(value):
    """The parts a value is made of, and how code reaches each: (names, get(i), code(expr, i))."""
    pd = sys.modules.get('pandas')
    if isinstance(value, dict):
        keys = list(value.keys())
        return [str(k) for k in keys], lambda i: value[keys[i]], lambda e, i: f'{e}[{keys[i]!r}]'
    if isinstance(value, (list, tuple)):
        return [f'[{i}]' for i in range(len(value))], lambda i: value[i], lambda e, i: f'{e}[{i}]'
    if pd is not None and isinstance(value, pd.DataFrame):
        cols = list(value.columns)
        return [str(c) for c in cols], lambda i: value.iloc[:, i], lambda e, i: f'{e}[{cols[i]!r}]'
    if isinstance(value, (str, bytes, int, float, bool, complex, type(None), types.ModuleType)) or callable(value): return None
    try: attrs = sorted(k for k, v in vars(value).items() if not k.startswith('_'))
    except TypeError: return None
    return attrs, lambda i: getattr(value, attrs[i]), lambda e, i: f'{e}.{attrs[i]}'

def kind_of(value):
    pd, np = sys.modules.get('pandas'), sys.modules.get('numpy')
    if pd is not None and isinstance(value, pd.DataFrame): return 'table'
    if np is not None and isinstance(value, np.ndarray) and value.ndim == 2: return 'table'
    if hasattr(value, 'params') and hasattr(value, 'bse'): return 'model'
    if hasattr(value, 'get_params') and hasattr(value, 'fit'): return 'model'
    if callable(value): return 'function'
    if pd is not None and isinstance(value, pd.Series): return 'vector'
    if np is not None and isinstance(value, np.ndarray) and value.ndim == 1: return 'vector'
    if isinstance(value, (list, tuple)) and value and all(isinstance(v, (int, float, str, bool)) or v is None for v in value[:200]): return 'vector'
    if isinstance(value, (str, bytes, int, float, bool, complex, type(None))) or (np is not None and isinstance(value, np.generic)): return 'value'
    if isinstance(value, (dict, list, tuple)) or parts(value): return 'list'
    return 'other'

def printed(value, limits, label):
    try: text = repr(value)
    except Exception as error: text = f'It could not be printed: {error}'
    cut = len(text.encode()) > limits['maxText']
    return {'label': label, 'text': text.encode()[:limits['maxText']].decode('utf-8', 'ignore') if cut else text, 'cut': cut}

def describe_value(value, msg, name, code, trail):
    pd, np = sys.modules.get('pandas'), sys.modules.get('numpy')
    limits, facts = msg['limits'], []
    def fact(label, v):
        if v is not None and v != '': facts.append({'label': label, 'value': clip(v, 200)})
    kind = kind_of(value)
    out = {'name': name, 'expression': code, 'trail': trail, 'kind': kind, 'type': type_name(value), 'size': size_of(value), 'bytes': bytes_of(value)}
    if kind == 'table':
        frame = value if pd is not None and isinstance(value, pd.DataFrame) else (pd or __import__('pandas')).DataFrame(value)
        fact('Rows', frame.shape[0]); fact('Columns', frame.shape[1]); fact('Missing values', int(frame.isna().sum().sum()))
        out['table'] = table_page(frame, msg)
    elif kind == 'model' and hasattr(value, 'params') and hasattr(value, 'bse'):
        for label, attr in (('Model', 'model'), ('Observations', 'nobs'), ('R²', 'rsquared'), ('Adjusted R²', 'rsquared_adj'), ('AIC', 'aic'), ('BIC', 'bic'), ('Log-likelihood', 'llf')):
            v = getattr(value, attr, None)
            if v is not None: fact(label, type(v).__name__ if attr == 'model' else number(v))
        frame = (pd or __import__('pandas')).DataFrame({'coef': value.params, 'std err': value.bse, **({'t / z': value.tvalues} if hasattr(value, 'tvalues') else {}), **({'P>|t|': value.pvalues} if hasattr(value, 'pvalues') else {})})
        out['table'] = table_page(frame.astype(float).round(6), msg)
        try: out['text'] = {'label': 'As it prints its summary', 'text': str(value.summary())[:limits['maxText']], 'cut': False}
        except Exception: pass
    elif kind == 'model':
        fact('Model', type(value).__name__)
        # The settings it was made with that differ from the class's defaults; all are among its parts.
        try:
            defaults = {k: p.default for k, p in __import__('inspect').signature(type(value).__init__).parameters.items()}
            for key, v in sorted(value.get_params(deep=False).items()):
                if key not in defaults or repr(defaults[key]) != repr(v): fact(key, repr(v))
        except Exception: pass
        coef = getattr(value, 'coef_', None)
        if coef is not None and np is not None:
            coef = np.atleast_2d(coef)
            names = list(getattr(value, 'feature_names_in_', [f'x{i}' for i in range(coef.shape[1])]))
            frame = (pd or __import__('pandas')).DataFrame(coef.T, index=[str(n) for n in names], columns=[f'coef {c}' for c in getattr(value, 'classes_', [])][-coef.shape[0]:] if coef.shape[0] > 1 else ['coef'])
            out['table'] = table_page(frame.round(6), msg)
        intercept = getattr(value, 'intercept_', None)
        if intercept is not None: fact('Intercept', ' '.join(number(v) for v in np.atleast_1d(intercept)) if np is not None else str(intercept))
        if hasattr(value, 'classes_'): fact('Classes', ', '.join(map(str, value.classes_)))
        if hasattr(value, 'n_features_in_'): fact('Features', value.n_features_in_)
        if coef is None and not hasattr(value, 'n_features_in_'): fact('Fitted', 'no')
    elif kind == 'value':
        out['values'] = {'total': 1, 'offset': 0, 'items': [{'name': None, 'value': cell_text(value, limits['maxText'])}]}
    elif kind == 'vector':
        series = (pd or __import__('pandas')).Series(value) if not (pd is not None and isinstance(value, pd.Series)) else value
        total, missing = len(series), int(series.isna().sum())
        fact('Length', total)
        if missing: fact('Missing', missing)
        numeric = (pd or __import__('pandas')).api.types.is_numeric_dtype(series) and not (pd or __import__('pandas')).api.types.is_bool_dtype(series)
        if numeric and total > 1 and missing < total:
            fact('Min', number(series.min())); fact('Median', number(series.median())); fact('Mean', number(series.mean())); fact('Max', number(series.max()))
            if total > 2: fact('SD', number(series.std()))
        elif total > 1 and total <= limits['maxSortRows']:
            counts = series.astype(str).value_counts(dropna=False)
            fact('Distinct', len(counts))
            first = dict(msg, offset=0, sort=None, filter=None)
            out['table'] = table_page((pd or __import__('pandas')).DataFrame({'value': counts.index.astype(str), 'count': counts.values}), first, [str(i + 1) for i in range(len(counts))])
        offset = min(msg['offset'], max(0, total - 1))
        labelled = not isinstance(series.index, (pd or __import__('pandas')).RangeIndex)
        out['values'] = {'total': total, 'offset': offset, 'items': [{'name': str(series.index[i]) if labelled else None, 'value': cell_text(series.iloc[i], limits['maxCellChars'])} for i in range(offset, min(total, offset + msg['limit']))]}
    elif kind == 'function':
        inspect = __import__('inspect')
        try: fact('Arguments', str(inspect.signature(value)))
        except Exception: pass
        try: text = inspect.getsource(value)
        except Exception: text = linecache.getlines(getattr(getattr(value, '__code__', None), 'co_filename', '')) and ''.join(linecache.getlines(value.__code__.co_filename)) or repr(value)
        cut = len(text.encode()) > limits['maxText']
        out['text'] = {'label': 'Code', 'text': text.encode()[:limits['maxText']].decode('utf-8', 'ignore') if cut else text, 'cut': cut}
    elif kind == 'other': out['text'] = printed(value, limits, 'As Python prints it')
    p = parts(value) if kind not in ('table', 'vector', 'value', 'function') else None
    if p and p[0]:
        names, get, reach = p
        total = len(names); offset = min(msg['offset'], max(0, total - 1)) if kind == 'list' else 0
        items = []
        for i in range(offset, min(total, offset + (msg['limit'] if kind == 'list' else limits['maxChildren']))):
            try: v = get(i)
            except Exception as error: v = error
            items.append({'index': i, 'name': names[i], 'type': type_name(v), 'size': size_of(v), 'summary': summary_of(v), 'expression': reach(code, i)})
        out['children'] = {'total': total, 'offset': offset, 'items': items}
    if kind == 'list' and 'children' not in out: out['text'] = printed(value, limits, 'As Python prints it')
    out['facts'] = facts
    return out

def figure_of(value):
    mfig = sys.modules.get('matplotlib.figure')
    if mfig is None: return None
    Figure = getattr(mfig, 'Figure', None)
    if Figure is None: return None
    if isinstance(value, Figure): return value
    for attr in ('figure', 'fig'):
        candidate = getattr(value, attr, None)
        if isinstance(candidate, Figure): return candidate
    return None

def inspect_value(msg):
    reply = lambda answer: emit({'id': msg['id'], 'kind': 'inspected', **answer})
    try:
        name = msg['name']
        if name not in namespace: return reply({'state': 'missing', 'problem': f'{name} is not in the session.'})
        value, code, trail = namespace[name], name, []
        for step in msg.get('path') or []:
            p = parts(value)
            if not p or step >= len(p[0]): return reply({'state': 'missing', 'problem': f'That part is no longer in {code}.'})
            value, code = p[1](step), p[2](code, step)
            trail.append({'index': step, 'name': p[0][step]})
        obj = describe_value(value, msg, name, code, trail)
        if msg.get('picture'):
            fig = figure_of(value)
            if fig is not None:
                shot = os.path.join(tempfile.gettempdir(), f"rho-py-inspect-{os.getpid()}-{msg['id']}.png")
                try:
                    fig.savefig(shot, dpi=144, bbox_inches='tight')
                    size = os.path.getsize(shot) if os.path.isfile(shot) else 0
                    max_pic = msg['limits'].get('maxPicture', 4 * 1024 * 1024)
                    if size > max_pic:
                        obj['pictureProblem'] = f'Its drawing takes {size / 1048576:.1f} MB as a picture, more than the {max_pic / 1048576:.1f} MB a reading keeps.'
                    elif size > 0:
                        w, h = fig.get_size_inches()
                        with open(shot, 'rb') as f:
                            obj['picture'] = {'data': base64.b64encode(f.read()).decode('ascii'), 'width': int(w * 144), 'height': int(h * 144)}
                except Exception as error:
                    obj['pictureProblem'] = f'{type(error).__name__}: {error}'
                finally:
                    if os.path.isfile(shot):
                        try: os.remove(shot)
                        except OSError: pass
                if obj.get('picture') and not msg.get('skipFigure') and extensions:
                    fig_file = os.path.join(tempfile.gettempdir(), f"rho-py-inspect-{os.getpid()}-{msg['id']}.figure.json")
                    described = describe(fig, fig_file, bbox_inches='tight')
                    if described and described.get('problem'):
                        obj['figureProblem'] = str(described['problem'])[:500]
                        if os.path.isfile(fig_file):
                            try: os.remove(fig_file)
                            except OSError: pass
                    elif described and os.path.isfile(fig_file):
                        obj['figureFile'] = fig_file
                        obj['figure'] = {'describer': described.get('describer', 'matplotlib'), 'marks': int(described.get('marks') or 0), 'bound': int(described.get('bound') or 0)}
                    elif os.path.isfile(fig_file):
                        try: os.remove(fig_file)
                        except OSError: pass
        reply({'state': 'shown', 'object': obj})
    except KeyboardInterrupt:
        reply({'state': 'timeout', 'problem': 'Reading the value took too long and was stopped.'})
    except Exception as error:
        reply({'state': 'failed', 'problem': f'{type(error).__name__}: {error}'})

# Resolve only names and ordinary attributes. Never call a property, __getattr__ or a function
# merely to read its arguments. Function code supplies names without evaluating annotations.
def completion_value(name):
    import builtins, inspect
    parts = name.split('.')
    value = namespace.get(parts[0], vars(builtins).get(parts[0]))
    bound = False
    for part in parts[1:]:
        parent = value
        value = inspect.getattr_static(parent, part, None)
        bound = not isinstance(parent, (type, types.ModuleType)) and isinstance(value, types.FunctionType)
        if isinstance(value, staticmethod): value, bound = value.__func__, False
        elif isinstance(value, classmethod): value, bound = value.__func__, True
    if isinstance(value, types.MethodType): value, bound = value.__func__, True
    if isinstance(value, type): value, bound = inspect.getattr_static(value, '__init__', None), True
    return value, bound

def argument_names(line):
    if '(' not in line: return None
    import inspect, tokenize
    tokens = []
    try:
        for token in tokenize.generate_tokens(io.StringIO(line).readline):
            if token.type not in (tokenize.NEWLINE, tokenize.NL, tokenize.ENDMARKER, tokenize.INDENT, tokenize.DEDENT): tokens.append(token)
    except (tokenize.TokenError, IndentationError): pass  # an unfinished call is expected
    stack = []
    for i, token in enumerate(tokens):
        if token.type == tokenize.OP:
            if token.string in '([{': stack.append((i, token.string))
            elif token.string in ')]}' and stack: stack.pop()
    if not stack or stack[-1][1] != '(': return None
    start = stack[-1][0]
    before = tokens[:start]
    if not before or before[-1].type != tokenize.NAME: return None
    i = len(before) - 1
    while i >= 2 and before[i - 1].string == '.' and before[i - 2].type == tokenize.NAME: i -= 2
    name = ''.join(t.string for t in before[i:])
    # Split only the call's own arguments; commas in a nested expression are not separators.
    segments, depth = [[]], 0
    for token in tokens[start + 1:]:
        if token.type == tokenize.OP:
            if token.string == ',' and depth == 0: segments.append([]); continue
            if token.string in '([{': depth += 1
            elif token.string in ')]}': depth -= 1
        segments[-1].append(token)
    tail = segments[-1]
    if tail and (len(tail) != 1 or tail[0].type != tokenize.NAME): return None
    prefix = tail[0].string if tail else ''
    supplied, positional = set(), 0
    for segment in segments[:-1]:
        if len(segment) >= 2 and segment[0].type == tokenize.NAME and segment[1].string == '=': supplied.add(segment[0].string)
        elif segment and segment[0].string not in ('*', '**'): positional += 1
    value, bound = completion_value(name)
    if isinstance(value, types.FunctionType):
        # Do not read annotations (which can be lazy), __signature__ or __wrapped__.
        code = value.__code__
        positional_names = list(code.co_varnames[:code.co_argcount])
        names = positional_names[max(code.co_posonlyargcount, positional + int(bound)):]
        names += list(code.co_varnames[code.co_argcount:code.co_argcount + code.co_kwonlyargcount])
    elif isinstance(value, (types.BuiltinFunctionType, types.MethodDescriptorType)):
        try: parameters = list(inspect.signature(value, follow_wrapped=False).parameters.values())
        except (ValueError, TypeError): return None
        names = []
        for p in parameters[int(bound):]:
            if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD) and positional: positional -= 1; continue
            if p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY): names.append(p.name)
    else: return None
    return len(prefix), [{'label': n, 'type': 'argument'} for n in names if n.startswith(prefix) and n not in supplied]

# Enumerate names from the session's import paths without importing packages. In particular,
# walk_packages() would execute __init__.py while the person is only typing an import.
def import_names(line):
    found = re.search(r'(?:^|;)\s*(?:from\s+([\w.]+)\s+import\s+(?:\w+\s*,\s*)*([\w]*)|import\s+(?:[\w.]+(?:\s+as\s+\w+)?\s*,\s*)*([\w.]*)|from\s+([\w.]*))$', line)
    if not found: return None
    import inspect, pkgutil
    parent, child, imported, source = found.groups()
    token = child if parent else imported if imported is not None else source
    if parent: head, prefix = parent, token
    else: head, _, prefix = token.rpartition('.')
    paths = list(sys.path)
    if head:
        for part in head.split('.'):
            if not part.isidentifier(): return len(prefix), []
            paths = [os.path.join(p or os.getcwd(), part) for p in paths if os.path.isdir(os.path.join(p or os.getcwd(), part))]
    names = set(sys.builtin_module_names) if not head else set()
    # pkgutil walks inside every package on a normal directory path.
    # Filter by the typed prefix before touching an entry's metadata.
    for folder in paths:
        if not isinstance(folder, str): continue
        folder = folder or os.getcwd()
        try:
            if not os.path.isdir(folder):
                # Keep support for zip imports and other non-directory finders.
                names.update(info.name for info in pkgutil.iter_modules([folder]))
                continue
            with os.scandir(folder) as entries:
                for entry in entries:
                    if not entry.name.startswith(prefix): continue
                    module = inspect.getmodulename(entry.name)
                    if module and module != '__init__' and '.' not in module:
                        names.add(module)
                    elif entry.name.isidentifier() and entry.is_dir():
                        # Nested namespace-package folders need no __init__.
                        if head:
                            names.add(entry.name)
                        else:
                            try:
                                with os.scandir(entry.path) as children:
                                    if any(inspect.getmodulename(c.name) == '__init__' for c in children):
                                        names.add(entry.name)
                            except OSError: pass
        except OSError: pass
    if head:
        loaded = sys.modules.get(head)
        if parent and loaded is not None: names.update(vars(loaded))
    return len(prefix), [{'label': n, 'type': 'property' if parent else 'variable'} for n in sorted(names) if n.startswith(prefix) and (prefix.startswith('_') or not n.startswith('_'))]

# The names that may follow a line being typed: the session's names, builtins and keywords, the
# attributes of a value after a dot, and the keys of a dict or the columns of a table inside the
# quotes of a subscript. A value is read only when it is named by plain names and dots; a call is
# never run, and a property is named without being read. Each name comes without what was typed
# before it, with how many characters of the line it replaces (back).
def completions(line):
    import keyword
    imported = import_names(line)
    if imported is not None: return imported
    arguments = argument_names(line)
    if arguments is not None and arguments[1]:
        back, items = arguments
        # Values remain available alongside argument names, as in the R console.
        prefix = line[-back:] if back else ''
        return back, items + [{'label': n, 'type': 'variable'} for n in namespace if prefix and n.startswith(prefix) and not n.startswith('_')]
    dotted = r'[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*'
    key = re.search(r'(' + dotted + r''')\s*\[\s*(['"])([^'"]*)$''', line)
    if key:
        try: holder = eval(key.group(1), namespace)
        except Exception: holder = None
        names = holder.keys() if isinstance(holder, dict) else getattr(holder, 'columns', [])
        try: names = [n for n in names if isinstance(n, str) and n.startswith(key.group(3))]
        except Exception: names = []
        return len(key.group(3)), [{'label': n, 'type': 'property'} for n in names]
    found = re.search(dotted + r'\.?$', line)
    token = found.group(0) if found else ''
    if not token: return 0, []
    # Completing ordinary names needs only the live namespace and Python's
    # existing names. Loading the interactive line editor can block on startup.
    if '.' not in token:
        import builtins
        seen, items = {'__builtins__'}, []
        for names, kind in ((keyword.kwlist, 'keyword'), (namespace, None), (vars(builtins), None)):
            for name in names:
                if not isinstance(name, str) or name in seen or not name.startswith(token): continue
                seen.add(name)
                items.append({'label': name, 'type': kind or ('function' if callable(names[name]) else 'variable')})
                if len(items) >= 5000: return len(token), items
        return len(token), items
    import rlcompleter
    completer, texts, i = rlcompleter.Completer(namespace), [], 0
    while i < 5000:
        try: text = completer.complete(token, i)
        except Exception: text = None
        if text is None: break
        texts.append(text); i += 1
    head = token.rsplit('.', 1)[0] + '.' if '.' in token else ''
    items, seen = [], set()
    for text in texts:
        name = re.sub(r'[( )]+$', '', text)[len(head):]
        if not name or name in seen or (head and name.startswith('__') and not token.rsplit('.', 1)[1].startswith('_')): continue
        seen.add(name)
        items.append({'label': name, 'type': 'keyword' if not head and keyword.iskeyword(name) else 'function' if text.rstrip().endswith(('(', ')')) else 'property' if head else 'variable'})
    return len(token) - len(head), items

def complete_line(msg):
    reply = lambda answer: emit({'id': msg['id'], 'kind': 'completed', **answer})
    try:
        most = msg.get('maxItems') or 200
        back, items = completions(msg.get('line') or '')
        reply({'state': 'shown', 'back': back, 'items': items[:most], 'omitted': max(0, len(items) - most)})
    except KeyboardInterrupt:
        reply({'state': 'timeout', 'problem': 'Completing the line took too long and was stopped.'})
    except Exception as error:
        reply({'state': 'failed', 'problem': f'{type(error).__name__}: {error}'})

def bytes_label(n):
    return f'{n / 1024 ** 3:.1f} GB' if n >= 1024 ** 3 else f'{n / 1024 ** 2:.1f} MB'

# Saving and restoring the session's values across stops and restarts. Each value is pickled to its
# own file, smallest first, so one unpicklable handle or huge array never keeps the rest from being
# saved. Top-level module aliases (such as np or pd) are recorded alongside them so code run after a
# restore finds its imports in place.
def external_handle(value):
    if isinstance(value, (io.IOBase, types.GeneratorType, types.CoroutineType, types.AsyncGeneratorType)): return True
    mod = getattr(type(value), '__module__', '') or ''
    name = type(value).__name__
    if mod.startswith(('sqlite3', ' psycopg', 'pymysql', 'socket', 'threading', '_thread', 'subprocess')) and any(w in name.lower() for w in ('conn', 'cursor', 'socket', 'lock', 'popen', 'thread')):
        return True
    return False

def checkpoint_digest(stream):
    import hashlib
    checksum = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        checksum.update(block)
    return checksum.hexdigest()

def save_checkpoint(msg):
    import pickle, shutil
    reply = lambda answer: emit({'id': msg['id'], 'kind': 'checkpointed', **answer})
    try:
        folder = msg['dir']
        vars_dir = os.path.join(folder, 'vars')
        tmp_dir = folder + '.tmp'
        if os.path.exists(tmp_dir): shutil.rmtree(tmp_dir, ignore_errors=True)
        os.makedirs(os.path.join(tmp_dir, 'vars'), exist_ok=True)
        max_bytes = int(msg.get('maxBytes') or 512 * 1024 * 1024)
        max_obj = int(msg.get('maxObjectBytes') or max_bytes)
        most = int(msg.get('maxVariables') or 200)
        dill = None
        try: import dill as _dill; dill = _dill
        except Exception: pass
        candidates = []
        for name in listed():
            val = namespace[name]
            candidates.append((bytes_of(val), name, val))
        candidates.sort(key=lambda item: (item[0], item[1]))
        entries, kept, skipped, total = [], [], [], 0
        # Share pickle identity across files. Advance the memo only after a
        # successful, within-budget write: skipped objects cannot be referenced.
        memo = None
        for idx, (est, name, val) in enumerate(candidates):
            info = {'name': name, 'type': type(val).__name__, 'size': size_of(val), 'bytes': est, 'summary': summary_of(val)}
            if external_handle(val):
                skipped.append({**info, 'reason': 'external-handle', 'problem': 'Holds an open file, generator, lock or connection that cannot move to a new process.'})
                continue
            if est > max_obj or total + est > max_bytes:
                skipped.append({**info, 'reason': 'exceeds-budget', 'problem': f'Takes {bytes_label(est)}, past the checkpoint limit ({bytes_label(min(max_obj, max_bytes))}).'})
                continue
            file_name = f'{idx}.pkl'
            target = os.path.join(tmp_dir, 'vars', file_name)
            used_serializer = 'pickle'
            try:
                with open(target, 'wb') as f:
                    writer = pickle.Pickler(f, protocol=pickle.HIGHEST_PROTOCOL)
                    if memo is not None: writer.memo = memo
                    writer.dump(val)
            except Exception as first_err:
                if os.path.exists(target):
                    try: os.remove(target)
                    except OSError: pass
                if dill is not None:
                    try:
                        with open(target, 'wb') as f: dill.dump(val, f)
                        used_serializer = 'dill'
                    except Exception:
                        if os.path.exists(target):
                            try: os.remove(target)
                            except OSError: pass
                        skipped.append({**info, 'reason': 'unserializable', 'problem': clip(f'{type(first_err).__name__}: {first_err}', 200)})
                        continue
                else:
                    skipped.append({**info, 'reason': 'unserializable', 'problem': clip(f'{type(first_err).__name__}: {first_err}', 200)})
                    continue
            actual = os.path.getsize(target)
            if actual > max_obj or total + actual > max_bytes:
                try: os.remove(target)
                except OSError: pass
                skipped.append({**info, 'reason': 'exceeds-budget', 'problem': f'Serializes to {bytes_label(actual)}, past the checkpoint limit ({bytes_label(min(max_obj, max_bytes))}).'})
                continue
            total += actual
            if used_serializer == 'pickle': memo = writer.memo
            with open(target, 'rb') as stream:
                entries.append({'name': name, 'file': file_name, 'bytes': actual,
                                'sha256': checkpoint_digest(stream), 'serializer': used_serializer})
            kept.append({**info, 'bytes': est or actual})
        kept.sort(key=lambda item: item['name'])
        modules = [[k, v.__name__] for k, v in namespace.items() if not k.startswith('_') and isinstance(v, types.ModuleType) and getattr(v, '__name__', None)]
        with open(os.path.join(tmp_dir, 'meta.json'), 'w', encoding='utf-8') as f:
            json.dump({'entries': entries, 'modules': modules, 'sharedMemo': True}, f, ensure_ascii=False)
        if os.path.exists(folder): shutil.rmtree(folder, ignore_errors=True)
        os.replace(tmp_dir, folder)
        reply({'ok': True, 'bytes': total, 'packages': [m[1] for m in modules], 'variables': kept[:most], 'variablesOmitted': max(0, len(kept) - most), 'skipped': skipped[:most]})
    except KeyboardInterrupt:
        reply({'ok': False, 'problem': 'Saving the checkpoint was interrupted.'})
    except Exception as error:
        reply({'ok': False, 'problem': f'{type(error).__name__}: {error}'})

class CheckpointStream:
    # One unpickler across the verified pickle fragments, without concatenating
    # their contents in RAM. Old independent pickles use a fresh reader instead.
    def read(self, size): return self.current.read(size)
    def readline(self): return self.current.readline()
    def readinto(self, buffer): return self.current.readinto(buffer)

def restore_checkpoint(msg):
    import importlib, pickle
    reply = lambda answer: emit({'id': msg['id'], 'kind': 'restored', **answer})
    try:
        folder = msg['dir']
        meta_path = os.path.join(folder, 'meta.json')
        most = int(msg.get('maxVariables') or 200)
        if not os.path.isfile(meta_path) or os.path.islink(meta_path):
            raise ValueError('Checkpoint metadata is missing or inaccessible.')
        with open(meta_path, encoding='utf-8') as f: meta = json.load(f)
        entries = meta['entries']
        names = {entry['name'] for entry in entries}
        if (len(names) != len(entries) or len(entries) != msg.get('expectedCount', len(entries))
                or not set(msg.get('expectedNames', [])).issubset(names)
                or sum(e['bytes'] for e in entries) != msg.get('expectedBytes', sum(e['bytes'] for e in entries))
                or [m[1] for m in meta['modules']][:200] != msg.get('packages', [])):
            raise ValueError('Checkpoint contents do not match the saved manifest.')
        dill = None
        try: import dill as _dill; dill = _dill
        except Exception: pass
        stream = CheckpointStream()
        reader = pickle.Unpickler(stream) if meta.get('sharedMemo') else None
        restored = {}
        quiet_out, quiet_err = io.StringIO(), io.StringIO()
        sys.stdout, sys.stderr = quiet_out, quiet_err
        try:
            for alias, mod_name in meta['modules']:
                restored[alias] = importlib.import_module(mod_name)
            for entry in entries:
                name, filename = entry['name'], entry['file']
                if not re.fullmatch(r'[0-9]+\.pkl', filename):
                    raise ValueError(f'Invalid checkpoint filename for {name}.')
                pkl = os.path.join(folder, 'vars', filename)
                if os.path.islink(os.path.dirname(pkl)) or os.path.islink(pkl) or not os.path.isfile(pkl):
                    raise ValueError(f'Missing checkpoint value: {name}.')
                with open(pkl, 'rb') as f:
                    if os.fstat(f.fileno()).st_size != entry['bytes'] or (
                            'sha256' in entry and checkpoint_digest(f) != entry['sha256']):
                        raise ValueError(f'Corrupt checkpoint value: {name}.')
                    f.seek(0)
                    if entry.get('serializer') == 'dill':
                        if dill is None: raise ImportError('This checkpoint requires dill.')
                        restored[name] = dill.load(f)
                    elif reader is not None:
                        stream.current = f
                        restored[name] = reader.load()
                    else:
                        restored[name] = pickle.load(f)
        finally:
            sys.stdout, sys.stderr = real_out, real_err
        namespace.update(restored)
        reply({'ok': True, 'variables': variables(most), 'missingPackages': []})
    except KeyboardInterrupt:
        reply({'ok': False, 'problem': 'Restoring the checkpoint was interrupted.'})
    except Exception as error:
        reply({'ok': False, 'problem': f'{type(error).__name__}: {error}'})

emit({'kind': 'ready', 'startNotice': True, 'version': 'Python ' + sys.version.split()[0], 'executable': sys.executable, 'pid': os.getpid(), 'host': platform.node(), 'folder': os.getcwd(), 'variables': variables(200)})
while True:
    try:
        line = requests.readline()
    except KeyboardInterrupt:
        continue
    if not line: break
    try:
        msg = json.loads(line)
        if msg.get('op') == 'run': run(msg)
        if msg.get('op') == 'complete': complete_line(msg)
        if msg.get('op') == 'inspect': inspect_value(msg)
        if msg.get('op') == 'checkpoint': save_checkpoint(msg)
        if msg.get('op') == 'restore': restore_checkpoint(msg)
    except KeyboardInterrupt:
        continue
