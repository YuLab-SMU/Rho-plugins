"""A single observation of an existing remote session, independent of its cell stream."""
import json
import os
import re
import socket
import subprocess
import sys
import time


def inspect_process(session, pid, host, mode):
    if not re.fullmatch(r's-[a-f0-9]{16}', session) or pid < 2 or host != socket.gethostname():
        raise ValueError()
    parent = None
    if mode == 'supervised':
        lease_path = os.path.expanduser('~/.cache/rho/remote-sessions/' + session + '/lease.json')
        with open(lease_path, 'rb') as f:
            lease = json.loads(f.read(8192))
        if lease['sessionId'] != session or lease['pid'] != pid:
            raise ValueError()
        parent = int(lease['shimPid'])
    elif mode != 'direct':
        raise ValueError()
    root = '/proc/' + str(pid)
    if os.stat(root).st_uid != os.getuid():
        raise ValueError()

    def sample():
        # stat starts with PID and a parenthesized name which can itself contain ')'.
        with open(root + '/stat') as f:
            fields = f.read(4096).rsplit(')', 1)[1].split()
        if parent is not None and int(fields[1]) != parent:
            raise ValueError()
        return fields, time.monotonic()

    fields, start = sample()
    with open(root + '/environ', 'rb') as f:
        env = dict(item.split(b'=', 1) for item in f.read(1024 * 1024).split(b'\0')
                   if item.startswith((b'SLURM_JOB_ID=', b'SLURM_JOBID=', b'RHO_KERNEL_SESSION_ID=')))
    if mode == 'direct' and env.get(b'RHO_KERNEL_SESSION_ID') != session.encode('ascii'):
        raise ValueError()
    with open(root + '/cgroup') as f:
        group = re.search(r'/job_(\d+)(?:/|$)', f.read(65536), re.M)
    time.sleep(.25)
    last, end = sample()
    if last[19] != fields[19]:  # process start time
        raise ValueError()
    ticks = os.sysconf('SC_CLK_TCK')
    cpu = int(last[11]) + int(last[12])
    usage = dict(cpuPercent=round(100 * (cpu - int(fields[11]) - int(fields[12])) / ticks / (end - start), 1),
                 cpuSeconds=round(cpu / ticks, 1), threads=int(last[17]),
                 rssBytes=int(last[21]) * os.sysconf('SC_PAGE_SIZE'))
    job = env.get(b'SLURM_JOB_ID', env.get(b'SLURM_JOBID', b'')).decode('ascii', 'ignore')
    return usage, group.group(1) if group else job


def command(*args):
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=2, env=dict(os.environ, LC_ALL='C'))
        if result.returncode == 0 and len(result.stdout) <= 65536:
            return result.stdout.decode('utf8', 'replace').strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    return None


def fields(line):
    return dict(pair.split('=', 1) for pair in (line or '').split() if '=' in pair)


def scheduler(host, job, pid, session=None):
    short = host.split('.')[0]
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]*', short):
        return {'slurm': 'unknown'}
    node = fields(command('scontrol', '-o', 'show', 'node', short))
    # Keep controller, node and process facts distinct. An idle node can host a direct session.
    result = {}
    if node.get('NodeName') == short:
        for src, key in [('State', 'nodeState'), ('CPUAlloc', 'nodeCpuAlloc'), ('CPUTot', 'nodeCpuTotal'),
                         ('RealMemory', 'nodeMemTotal'), ('AllocMem', 'nodeMemAlloc'), ('CPULoad', 'nodeLoad')]:
            if node.get(src):
                result[key] = node[src]
    controller = command('scontrol', 'ping')
    if controller:
        for name, state in re.findall(r'at (\S+) is (UP|DOWN)', controller):
            if name.split('.')[0] == short:
                result['controller'] = state
    if not job and (node or controller):
        info = command('scontrol', 'pidinfo', str(pid))
        found = re.search(r'\bjob(?:\s*id)?\s*[=: ]\s*(\d+)\b', info or '', re.I)
        job = found.group(1) if found else ''
    if not job:
        result['slurm'] = 'not-detected' if node or controller else 'unknown'
        return result
    result['slurm'] = 'unverified'
    if not re.fullmatch(r'[0-9]{1,12}', job):
        return result
    result['jobId'] = job
    detail = fields(command('scontrol', '-o', 'show', 'job', job))
    if detail.get('JobId') != job or not detail.get('UserId', '').endswith('(%d)' % os.getuid()):
        return result
    if session and (detail.get('JobName') != 'rho-' + session or detail.get('NodeList') != short):
        raise ValueError()
    result['slurm'] = 'job'
    for src, key in [('JobState', 'jobState'), ('Partition', 'partition'), ('NodeList', 'nodes'),
                     ('ReqTRES', 'requested'), ('AllocTRES', 'allocated'), ('RunTime', 'elapsed'),
                     ('TimeLimit', 'timeLimit'), ('TRES', 'tres'), ('NumCPUs', 'jobCpus')]:
        if detail.get(src) and detail[src] != '(null)':
            result[key] = detail[src] if len(detail[src]) <= 256 else detail[src][:255] + '…'
    # Older controllers report a single TRES field. Only the accounting record
    # can distinguish a request from a grant in that case.
    if 'requested' not in result or 'allocated' not in result:
        records = command('sacct', '-n', '-P', '-X', '-j', job, '-o', 'JobIDRaw,ReqTRES,AllocTRES')
        for line in (records or '').splitlines():
            parts = line.split('|')
            if len(parts) >= 3 and parts[0] == job:
                if parts[1]:
                    result.setdefault('requested', parts[1])
                if parts[2]:
                    result.setdefault('allocated', parts[2])
    # Accounting is optional. MaxRSS is a per-task peak in a step, not a job total.
    stats = command('sstat', '-a', '-j', job, '-n', '-P', '-o', 'JobID,AveCPU,MaxRSS')
    steps = []
    for line in (stats or '').splitlines():
        row = line.split('|')
        if len(row) >= 3 and row[0].startswith(job + '.') and (row[1] or row[2]):
            steps.append('%s · avg CPU %s · max RSS %s' % (row[0], row[1] or '—', row[2] or '—'))
    if steps:
        result['steps'] = '\n'.join(steps[:3]) + ('\n…' if len(steps) > 3 else '')
    return result


if __name__ == '__main__':
    try:
        session, pid, host, mode = sys.argv[1:5]
        if mode == 'slurm':
            # This PID lives on a different machine. Never sample an unrelated
            # process with the same number on the login host.
            job = sys.argv[5]
            if not re.fullmatch(r's-[a-f0-9]{16}', session) or not re.fullmatch(r'[0-9]{1,12}', job):
                raise ValueError()
            usage = scheduler(host, job, None, session)
        else:
            usage, job = inspect_process(session, int(pid), host, mode)
            usage.update(scheduler(host, job, int(pid)))
        print('RHO_RESOURCES ' + json.dumps(usage))
    except (OSError, KeyError, IndexError, ValueError, TypeError):
        sys.exit(3)
