"""Bounded file access. Only one-shot commands can write. The browsing loop is read-only."""
import errno
import hashlib
import json
import os
import secrets
import stat
import sys


sequence = None


def send(kind, message='', data=b'', **facts):
    header = json.dumps(dict(seq=sequence, kind=kind, message=message, size=len(data), **facts))
    sys.stdout.buffer.write(b'\x1eRHO\x1e' + header.encode('ascii') + b'\n' + data)
    sys.stdout.buffer.flush()
    raise SystemExit(0)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_current(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            send('scope', 'Select a regular file.')
        if info.st_size > limit:
            send('limit', 'This file exceeds the document byte limit.')
        data = f.read(limit + 1)
        if len(data) != info.st_size or os.fstat(fd).st_mtime_ns != info.st_mtime_ns:
            send('conflict', 'The server file changed during the read. Open it again.')
        return data, info


def replace(directory, name, limit, old, info, wanted):
    # Opening for writing without truncation checks the file's permissions too.
    fd = os.open(name, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    try:
        if not os.path.samestat(info, os.fstat(fd)):
            send('conflict', 'The server file changed. Your draft is kept.')
    finally:
        os.close(fd)
    if info.st_nlink != 1 or info.st_mode & (stat.S_ISUID | stat.S_ISGID):
        send('scope', 'Files with multiple hard links or special execution permissions cannot be replaced.')
    data = sys.stdin.buffer.read(limit + 1)
    if len(data) > limit or sha(data) != wanted:
        send('invalid', 'The complete draft did not arrive. No server file was changed.')
    temporary = '.rho-save-' + secrets.token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            created = os.fstat(fd)
            if (created.st_uid, created.st_gid) != (info.st_uid, info.st_gid):
                os.fchown(fd, info.st_uid, info.st_gid)
            os.fchmod(fd, stat.S_IMODE(info.st_mode))
            os.fsync(fd)
        latest, current = read_current(directory, name, limit)
        if not os.path.samestat(info, current) or current.st_ctime_ns != info.st_ctime_ns or latest != old:
            send('conflict', 'The server file changed during save. Your draft is kept.')
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        temporary = None
    finally:
        if temporary:
            os.unlink(temporary, dir_fd=directory)


def listing(directory, here, limit):
    # The same NUL-separated records as find. Never send a partial record.
    data = bytearray(b'\x1eRHO\x1e' + os.fsencode(here) + b'\n')
    if len(data) > limit:
        send('limit', 'The directory path exceeds the listing byte limit.')
    with os.scandir(directory) as entries:
        for entry in entries:
            try:
                info = entry.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue
            kind = stat.filemode(info.st_mode)[0].replace('-', 'f')
            record = ('%s\t%d\t%d\t' % (kind, info.st_size, int(info.st_mtime))).encode() + os.fsencode(entry.name) + b'\0'
            if len(data) + len(record) > limit:
                send('list', data=data, cut=True)
            data.extend(record)
    send('list', data=data, cut=False)


def access(folder, action, relative, limit, anchor, expected='-', wanted='-'):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = None
    try:
        root = os.path.realpath(os.path.expanduser(folder))
        directory = os.open(root, flags)
        root_info = os.fstat(directory)
        root_id = sha(os.fsencode(root) + b'\0' + str((root_info.st_dev, root_info.st_ino)).encode())
        if anchor != '-' and anchor != root_id:
            send('scope', 'The server root changed. Reopen the file from Files.')
        if action == 'ping':
            send('ping', root=root_id)
        parts = relative.split('/')
        if action == 'list':
            if os.path.isabs(relative) or '..' in parts:
                send('scope', 'Select a folder inside the server folder.')
            here = os.path.realpath(os.path.join(root, relative))
            if os.path.commonpath([root, here]) != root:
                send('scope', 'That folder leads outside the server folder.')
            parts = os.path.relpath(here, root).split('/') if here != root else []
        else:
            if any(p in ('', '.', '..', '.git', '.rho') for p in parts):
                send('scope', 'Select a file inside the server folder.')
            name = parts.pop()
        for part in parts:
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        if action == 'list':
            listing(directory, here, limit)
        contents, meta = read_current(directory, name, limit)
        actual = sha(contents)
        if wanted == '-':
            send('read', data=contents, root=root_id, digest=actual)
        if actual != wanted:
            if actual != expected:
                send('conflict', 'The server file changed since you opened it. Your draft is kept.')
            replace(directory, name, limit, contents, meta, wanted)
        send('saved', root=root_id, digest=wanted)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            send('scope', 'Select a regular file without symbolic links.')
        if exc.errno == errno.ENOENT:
            send('not_found', 'The server file or its parent folder no longer exists.')
        send('condition', 'Server file access failed. ' + str(exc.strerror))
    finally:
        if directory is not None:
            os.close(directory)


if len(sys.argv) == 3 and sys.argv[1] == '--browse':
    # The root is fixed by the launching host. No command or write payload
    # is accepted from the stream, even for a malformed request.
    for line in sys.stdin.buffer:
        sequence, action, relative, limit, anchor = json.loads(line)
        if action not in ('ping', 'list', 'read') or limit < 0:
            break
        try:
            access(sys.argv[2], action, relative, limit, anchor)
        except SystemExit as reply:
            if reply.code != 0:
                raise
else:
    folder, relative, maximum, anchor, expected, wanted = sys.argv[1:]
    access(folder, 'document', relative, int(maximum), anchor, expected, wanted)
