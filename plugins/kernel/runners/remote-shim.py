#!/usr/bin/env python3
"""Zero-Node POSIX reattachable remote kernel supervisor for Rho.

Uses only the Python 3 standard library (no Node.js, no third-party packages,
no glibc >= 2.34 requirements). Keeps one remote R or Python runner alive in
its own process group across SSH disconnects / laptop sleep, buffers output
and answer frames in a bounded ring buffer, and replays missed frames upon
reattachment with the same sessionId.
"""

import codecs
import errno
import hmac
import json
import os
import re
import secrets
import select
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time

MARKER = b"\x1eRHO\x1e\n"
MAX_BUFFER_BYTES = 2 * 1024 * 1024
DEFAULT_IDLE_DETACH_SEC = 24 * 3600


def ensure_private_dir(path: str) -> None:
    os.makedirs(path, mode=0o700, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass


def socket_path_for(session_id: str) -> str:
    # Unix domain socket paths are capped at 104 bytes on macOS / 108 on Linux.
    uid = os.getuid() if hasattr(os, "getuid") else 0
    base = os.path.join("/tmp", f"rho-k-{uid}")
    ensure_private_dir(base)
    safe = "".join(ch for ch in session_id if ch.isalnum() or ch in ("-", "_"))[:48] or "session"
    return os.path.join(base, f"{safe}.sock")


def atomic_write_json(path: str, data: dict) -> None:
    tmp = f"{path}.{os.getpid()}.tmp"
    payload = json.dumps(data).encode("utf-8")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, payload)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def read_lease(session_dir: str):
    try:
        with open(os.path.join(session_dir, "lease.json"), "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def slurm_command(session_id, request, program, runner_path, workdir):
    login = socket.gethostname().split(".")[0]
    return [
        "srun", "--nodes=1", "--ntasks=1", "--immediate=30", "--exclude=" + login,
        "--job-name=rho-" + session_id, "--partition=" + request["partition"],
        "--cpus-per-task=%d" % request["cpus"], "--mem=%dM" % request["memoryMiB"],
        "--time=%d" % request["minutes"], "python3", "-I", os.path.abspath(__file__),
        "compute", session_id, login, request["partition"], program, runner_path, workdir,
    ]


def compute(session, login, partition, program, runner, workdir):
    # One task on one node. Verify the scheduler record before running even the
    # place's setup or checkpoint restore. A login shell alone cannot supply it.
    host = socket.gethostname()
    node = host.split(".")[0]
    job = os.environ.get("SLURM_JOB_ID", "")
    if node == login or not re.fullmatch(r"[0-9]{1,12}", job) or not os.environ.get("SLURM_STEP_ID", "").isdigit():
        sys.exit("Slurm did not provide a compute step outside the login host.")
    try:
        line = subprocess.check_output(["scontrol", "-o", "show", "job", job], timeout=5, universal_newlines=True)
    except (OSError, subprocess.SubprocessError):
        sys.exit("Could not verify the Slurm job on the compute node.")
    detail = dict(x.split("=", 1) for x in line.split() if "=" in x)
    if (detail.get("JobId") != job or detail.get("JobName") != "rho-" + session or
            detail.get("JobState") != "RUNNING" or detail.get("NodeList") != node or
            detail.get("Partition") != partition or not detail.get("UserId", "").endswith("(%d)" % os.getuid())):
        sys.exit("Slurm job, owner, partition or compute node did not match this session.")
    # Report the verified allocation clock before setup. Queue time is not runtime.
    print(json.dumps(dict(kind="allocation", jobId=job, host=host, loginHost=login,
                          elapsed=detail.get("RunTime"), timeLimit=detail.get("TimeLimit"))), flush=True)
    # srun carries two streams. Reserve stdout for answers, ordinary output and
    # login banners go to stderr. Keep setup off the public Slurm command line.
    os.dup2(1, 3)
    os.dup2(2, 1)
    os.environ["RHO_KERNEL_SESSION_ID"] = session
    os.environ["RHO_SLURM_STEP"] = "1"
    setup = os.environ.pop("RHO_SLURM_SETUP", "")
    script = 'cd -- "$3" || exit 97\n' + setup + '\ncd -- "$3" || exit 97\nexec "$1" "$2" "$PWD"'
    os.execlp("bash", "bash", "-lc", script, "rho", program, runner, workdir)


def cmd_serve(session_dir: str, runner_path: str, program: str, idle_detach_sec: int, slurm=None) -> int:
    ensure_private_dir(session_dir)
    session_id = os.path.basename(session_dir.rstrip("/"))
    sock_path = socket_path_for(session_id)
    token = secrets.token_hex(24)
    workdir = os.getcwd()

    # Detach into our own session so SIGHUP on SSH disconnect never kills the daemon.
    try:
        os.setsid()
    except OSError:
        pass
    signal.signal(signal.SIGHUP, signal.SIG_IGN)

    try:
        os.unlink(sock_path)
    except OSError:
        pass

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old_umask = os.umask(0o077)
    try:
        srv.bind(sock_path)
        os.chmod(sock_path, 0o600)
        srv.listen(4)
    finally:
        os.umask(old_umask)

    # Create pipe for fd 3 (structured JSON answers from runner.R / runner.py).
    # In Python 3 (PEP 446), all daemon fds (srv, ans_r, etc.) already have FD_CLOEXEC set;
    # close_fds=False avoids _posixsubprocess closing fd 3 after child_preexec dups into it.
    ans_r, ans_w = os.pipe()

    def child_preexec() -> None:
        os.setsid()
        if ans_w != 3:
            os.dup2(ans_w, 3)
            os.close(ans_w)
        else:
            os.set_inheritable(3, True)
        if slurm:
            # stderr already points to the ordinary output pipe.
            os.dup2(3, 1)
            os.close(3)

    lock = threading.Lock()
    # The stdout and answer readers run on different threads. sendall can
    # yield halfway through a large JSON frame. Serialize the sequence number,
    # replay boundary and wire order, without holding the state lock on I/O.
    output_lock = threading.Lock()
    # A delayed interrupt (including scancel) must finish before any client,
    # even a new attachment, can dispatch another cell to this interpreter.
    dispatch_lock = threading.Lock()
    events = []  # list of (seq, encoded_line_bytes)
    seq_counter = 0
    last_run_id = None
    buffered_bytes = 0
    active_client = [None]
    child_exited = [None]
    terminating = [False]
    cleaned = [False]
    detach_deadline = [time.monotonic() + idle_detach_sec]
    child_holder = [None]

    def cleanup_and_exit() -> None:
        with lock:
            if cleaned[0]:
                return
            cleaned[0] = True
        try:
            srv.close()
        except OSError:
            pass
        try:
            os.unlink(sock_path)
        except OSError:
            pass
        try:
            os.unlink(os.path.join(session_dir, "lease.json"))
        except OSError:
            pass
        try:
            shutil.rmtree(session_dir, ignore_errors=True)
        except OSError:
            pass
        os._exit(0)

    def send_raw(conn, payload: bytes) -> bool:
        try:
            conn.sendall(payload)
            return True
        except OSError:
            return False

    def push_event(stream: str, data) -> None:
        nonlocal seq_counter, buffered_bytes
        with output_lock:
            with lock:
                seq_counter += 1
                entry = {"seq": seq_counter, "stream": stream, "data": data}
                raw = (json.dumps(entry) + "\n").encode("utf-8")
                events.append((seq_counter, raw))
                buffered_bytes += len(raw)
                while buffered_bytes > MAX_BUFFER_BYTES and len(events) > 1:
                    _, dropped = events.pop(0)
                    buffered_bytes -= len(dropped)
                conn = active_client[0]
            if conn is not None:
                if not send_raw(conn, raw):
                    with lock:
                        if active_client[0] is conn:
                            active_client[0] = None
                            detach_deadline[0] = time.monotonic() + idle_detach_sec
                    try:
                        conn.close()
                    except OSError:
                        pass

    def signal_child(sig_name: str) -> None:
        ch = child_holder[0]
        if not ch or child_exited[0] is not None:
            return
        sig_map = {
            "SIGINT": signal.SIGINT,
            "SIGTERM": signal.SIGTERM,
            "SIGKILL": signal.SIGKILL,
        }
        sig = sig_map.get(sig_name, signal.SIGTERM)
        try:
            os.killpg(ch.pid, sig)
        except OSError:
            try:
                ch.send_signal(sig)
            except OSError:
                pass

    def terminate_child() -> None:
        with lock:
            if terminating[0]:
                return
            terminating[0] = True
        ch = child_holder[0]
        if not ch or child_exited[0] is not None:
            cleanup_and_exit()
            return
        try:
            if ch.stdin:
                ch.stdin.close()
        except OSError:
            pass
        if not slurm:
            signal_child("SIGTERM")

        def force_kill() -> None:
            # Let EOF reach an idle interpreter. Killing srun first turns an
            # otherwise successful analysis into a failed accounting record.
            if slurm:
                time.sleep(2.0)
                if child_exited[0] is not None:
                    return
                signal_child("SIGTERM")
            time.sleep(3.0)
            signal_child("SIGKILL")
            cleanup_and_exit()

        threading.Thread(target=force_kill, daemon=True).start()

    def on_term(_signum, _frame) -> None:
        terminate_child()

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)

    try:
        child = subprocess.Popen(
            slurm_command(session_id, slurm, program, runner_path, workdir) if slurm else [program, runner_path, workdir],
            cwd=workdir,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            preexec_fn=child_preexec,
            close_fds=False,
        )
        child_holder[0] = child
    except OSError as exc:
        os.close(ans_w)
        os.close(ans_r)
        push_event("error", {"code": errno.errorcode.get(exc.errno, None), "message": str(exc)})
        push_event("exit", {"code": 127, "signal": None})
        child_exited[0] = {"code": 127, "signal": None}
    else:
        os.close(ans_w)

        def read_fd_loop(fd_or_stream, stream_name: str, is_fd: bool) -> None:
            # A byte chunk can end in the middle of a label or column name.
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            try:
                while True:
                    chunk = os.read(fd_or_stream, 16384) if is_fd else fd_or_stream.read1(16384)
                    text = decoder.decode(chunk, final=not chunk)
                    if text:
                        push_event(stream_name, text)
                    if not chunk:
                        break
            except OSError:
                pass
            finally:
                if is_fd:
                    try:
                        os.close(fd_or_stream)
                    except OSError:
                        pass

        def wait_child() -> None:
            rc = child.wait()
            code = rc if rc >= 0 else None
            sig_num = -rc if rc < 0 else None
            sig_name = signal.Signals(sig_num).name if sig_num else None
            with lock:
                child_exited[0] = {"code": code, "signal": sig_name}
                has_client = active_client[0] is not None
                is_stopping = terminating[0]
            push_event("exit", {"code": code, "signal": sig_name})
            if is_stopping and not has_client:
                cleanup_and_exit()
                return
            # Leave brief window for attached or reconnecting client to observe exit.
            time.sleep(0.3 if has_client else 1.5)
            cleanup_and_exit()

        threading.Thread(target=read_fd_loop, args=(child.stdout, "stdout", False), daemon=True).start()
        threading.Thread(target=read_fd_loop, args=(ans_r, "answers", True), daemon=True).start()
        threading.Thread(target=wait_child, daemon=True).start()

    # Publish lease atomically once socket + runner are live.
    atomic_write_json(
        os.path.join(session_dir, "lease.json"),
        {
            "sessionId": session_id,
            "shimPid": os.getpid(),
            "pid": child_holder[0].pid if child_holder[0] else None,
            "socketPath": sock_path,
            "token": token,
            "program": program,
            "workdir": workdir,
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        },
    )

    def handle_client(conn: socket.socket) -> None:
        nonlocal buffered_bytes, last_run_id
        conn.settimeout(5.0)
        buf = b""
        authed = False
        try:
            while True:
                chunk = conn.recv(16384)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    raw_line, buf = buf.split(b"\n", 1)
                    try:
                        msg = json.loads(raw_line.decode("utf-8"))
                    except Exception:
                        return
                    if not isinstance(msg, dict):
                        return
                    if not authed:
                        cand = str(msg.get("auth", ""))
                        if not hmac.compare_digest(cand, token):
                            return
                        authed = True
                        conn.settimeout(None)
                        from_seq = msg.get("fromSeq", 0)
                        if not isinstance(from_seq, int):
                            from_seq = 0
                        with output_lock:
                            with lock:
                                prev = active_client[0]
                                active_client[0] = conn
                                detach_deadline[0] = float("inf")
                                accepted_run = last_run_id
                                first_seq = events[0][0] if events else seq_counter + 1
                                through_seq = seq_counter
                                replay = [raw for (s, raw) in events if s > from_seq]
                                pid = child_holder[0].pid if child_holder[0] else None
                            if prev is not None and prev is not conn:
                                try:
                                    prev.close()
                                except OSError:
                                    pass
                            attached_line = (json.dumps({"seq": 0, "stream": "attached", "pid": pid, "lastRunId": accepted_run,
                                                         "sessionId": session_id, "firstSeq": first_seq,
                                                         "throughSeq": through_seq, "scopedSignals": True}) + "\n").encode("utf-8")
                            if not send_raw(conn, attached_line):
                                return
                            for raw in replay:
                                if not send_raw(conn, raw):
                                    return
                        continue

                    with lock:
                        if active_client[0] is not conn:
                            return
                    op = msg.get("op")
                    if op == "write":
                        with dispatch_lock:
                            ch = child_holder[0]
                            if ch and ch.stdin and child_exited[0] is None:
                                try:
                                    with lock:
                                        if active_client[0] is not conn:
                                            return
                                        if isinstance(msg.get("runId"), str):
                                            last_run_id = msg["runId"]
                                    ch.stdin.write(str(msg.get("data", "")).encode("utf-8"))
                                    ch.stdin.flush()
                                except OSError:
                                    pass
                    elif op == "endStdin":
                        ch = child_holder[0]
                        if ch and ch.stdin:
                            try:
                                ch.stdin.close()
                            except OSError:
                                pass
                    elif op == "signal":
                        with dispatch_lock:
                            sig = str(msg.get("signal", "SIGINT"))
                            if sig == "SIGINT" and "runId" in msg:
                                with lock:
                                    if (active_client[0] is not conn or msg.get("sessionId") != session_id
                                            or msg["runId"] != last_run_id):
                                        continue
                            if slurm and sig == "SIGINT":
                                # One Ctrl-C to srun prints status. Signal the named
                                # job's step instead, only on an explicit Interrupt.
                                job = msg.get("jobId")
                                if isinstance(job, str) and re.fullmatch(r"[0-9]{1,12}", job):
                                    try:
                                        subprocess.run(["scancel", "--signal=INT", "--name=rho-" + session_id, job],
                                                       timeout=3, check=True, stdin=subprocess.DEVNULL)
                                    except (OSError, subprocess.SubprocessError):
                                        push_event("stdout", "Slurm could not deliver the interrupt.\n")
                            else:
                                signal_child(sig)
                    elif op == "ack":
                        ack_seq = msg.get("seq", 0)
                        if isinstance(ack_seq, int) and ack_seq > 0:
                            with lock:
                                while events and events[0][0] <= ack_seq:
                                    _, dropped = events.pop(0)
                                    buffered_bytes -= len(dropped)
                    elif op == "stop":
                        terminate_child()
                        return
        except OSError:
            pass
        finally:
            with lock:
                if active_client[0] is conn:
                    active_client[0] = None
                    detach_deadline[0] = time.monotonic() + idle_detach_sec
                    if child_exited[0] is not None:
                        threading.Thread(target=cleanup_and_exit, daemon=True).start()
            try:
                conn.close()
            except OSError:
                pass

    srv.settimeout(1.0)
    while True:
        try:
            conn, _ = srv.accept()
            threading.Thread(target=handle_client, args=(conn,), daemon=True).start()
        except socket.timeout:
            with lock:
                no_client = active_client[0] is None
                expired = no_client and time.monotonic() >= detach_deadline[0]
            if expired:
                terminate_child()
        except OSError:
            break
    return 0


def cmd_attach(session_dir: str, from_seq: int) -> int:
    lease = read_lease(session_dir)
    if not lease or not lease.get("socketPath") or not lease.get("token"):
        return 91
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(lease["socketPath"])
    except OSError:
        return 91

    auth_line = (json.dumps({"auth": lease["token"], "fromSeq": from_seq}) + "\n").encode("utf-8")
    try:
        sock.sendall(auth_line)
    except OSError:
        sock.close()
        return 91

    stdout_fd = sys.stdout.fileno()
    stdin_fd = sys.stdin.fileno()
    os.write(stdout_fd, MARKER)

    sock_fd = sock.fileno()
    stdin_open = True
    try:
        while True:
            rlist = [sock_fd] + ([stdin_fd] if stdin_open else [])
            readable, _, _ = select.select(rlist, [], [], 5.0)
            if sock_fd in readable:
                data = sock.recv(16384)
                if not data:
                    break
                view = memoryview(data)
                sent = 0
                while sent < len(view):
                    n = os.write(stdout_fd, view[sent:])
                    if n <= 0:
                        break
                    sent += n
            if stdin_open and stdin_fd in readable:
                in_data = os.read(stdin_fd, 16384)
                if not in_data:
                    # SSH client disconnected: exit cleanly WITHOUT stopping remote runner!
                    stdin_open = False
                    break
                sock.sendall(in_data)
    except OSError:
        pass
    finally:
        try:
            sock.close()
        except OSError:
            pass
    return 0


def cmd_stop(session_dir: str) -> int:
    lease = read_lease(session_dir)
    if not lease:
        return 0
    sock_path = lease.get("socketPath")
    token = lease.get("token")
    stopped = False
    if sock_path and token:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(2.0)
        try:
            sock.connect(sock_path)
            sock.sendall((json.dumps({"auth": token, "fromSeq": 2147483647}) + "\n").encode("utf-8"))
            sock.recv(4096)
            sock.sendall((json.dumps({"op": "stop"}) + "\n").encode("utf-8"))
            stopped = True
            # Wait briefly for socket close
            sock.settimeout(2.5)
            try:
                while sock.recv(4096):
                    pass
            except OSError:
                pass
        except OSError:
            pass
        finally:
            try:
                sock.close()
            except OSError:
                pass
    if not stopped:
        for pid_key in ("pid", "shimPid"):
            pid = lease.get(pid_key)
            if isinstance(pid, int) and pid > 1:
                try:
                    os.killpg(pid, signal.SIGTERM)
                except OSError:
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except OSError:
                        pass
    return 0


def main() -> int:
    if len(sys.argv) < 3:
        return 2
    mode = sys.argv[1]
    if mode == "serve":
        if len(sys.argv) < 5:
            return 2
        idle_sec = int(sys.argv[5]) if len(sys.argv) > 5 else DEFAULT_IDLE_DETACH_SEC
        return cmd_serve(sys.argv[2], sys.argv[3], sys.argv[4], idle_sec,
                         json.loads(sys.argv[6]) if len(sys.argv) > 6 else None)
    if mode == "compute":
        return compute(*sys.argv[2:])
    if mode == "attach":
        from_seq = int(sys.argv[3]) if len(sys.argv) > 3 else 0
        return cmd_attach(sys.argv[2], from_seq)
    if mode == "stop":
        return cmd_stop(sys.argv[2])
    return 2


if __name__ == "__main__":
    sys.exit(main())
