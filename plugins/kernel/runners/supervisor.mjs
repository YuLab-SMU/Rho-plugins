// A resident local wrapper that holds one R or Python runner across restarts of Rho. It keeps the
// runner's standard streams and answers on a local socket authenticated by a random token, buffers
// recent events while Rho is away, and ends the runner when told to, when its lease file, project
// folder or ephemeral owner state is removed while detached, or after idleDetachMs without a client.
import { spawn, spawnSync } from 'node:child_process';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const configPath = process.argv[2];
if (!configPath) process.exit(2);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
try { fs.unlinkSync(configPath); } catch {}

const {
  sessionId, token, socketPath, leaseFile, program, args, cwd, env,
  windowsR, language = null, notebook = null, projectRoot = cwd,
  ownerStateDir = null, ephemeralOwnerState = false,
  maxBufferBytes = 2 * 1024 * 1024, idleDetachMs = 24 * 3600 * 1000, stopGraceMs = 3000,
} = config;
const tokenBuf = Buffer.from(String(token), 'utf8');
const ownGroup = process.platform === 'win32' ? { windowsHide: true } : { detached: true };
const startedAt = new Date().toISOString();

let answerServer = null;
let rPipeName = '';
if (windowsR) {
  rPipeName = `\\\\.\\pipe\\rho-kernel-ans-${randomBytes(12).toString('hex')}`;
  answerServer = net.createServer();
}

const seqEvents = [];
let seqCounter = 0;
let lastRunId = null;
let bufferedBytes = 0;
let activeClient = null;
let childExited = null;
let detachTimer = null;
let terminating = false;
let cleanedUp = false;

function writeLease(detachedAt) {
  try {
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true, mode: 0o700 });
    const tmp = `${leaseFile}.${process.pid}.tmp`;
    const payload = {
      sessionId,
      supervisorPid: process.pid,
      pid: child?.pid ?? null,
      socketPath,
      token,
      startedAt,
      ...(language ? { language } : {}),
      ...(notebook ? { notebook } : {}),
      ...(projectRoot ? { projectRoot } : {}),
      ...(ownerStateDir ? { ownerStateDir } : {}),
      ...(ephemeralOwnerState ? { ephemeralOwnerState: true } : {}),
      detachedAt,
    };
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, leaseFile);
  } catch {}
}

function pushEvent(stream, data) {
  const entry = { seq: ++seqCounter, stream, data };
  const size = typeof data === 'string' ? Buffer.byteLength(data) : 64;
  seqEvents.push({ entry, size });
  bufferedBytes += size;
  while (bufferedBytes > maxBufferBytes && seqEvents.length > 1) {
    const dropped = seqEvents.shift();
    bufferedBytes -= dropped.size;
  }
  if (activeClient && !activeClient.destroyed) {
    activeClient.write(JSON.stringify(entry) + '\n');
  }
}

function armDetachTimer() {
  clearTimeout(detachTimer);
  detachTimer = setTimeout(() => terminateChild(), idleDetachMs);
  detachTimer.unref?.();
}

function terminateChild() {
  if (terminating) return;
  terminating = true;
  clearTimeout(detachTimer);
  if (!child || childExited) {
    cleanupAndExit();
    return;
  }
  let treeStopped = false;
  // Windows needs a live root to find descendants. Finish taskkill in this one-runner
  // supervisor before an endStdin message or a disconnect can end the runner first.
  if (process.platform === 'win32' && child.pid && child.exitCode === null && child.signalCode === null) {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const result = spawnSync(taskkill, ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true, stdio: 'ignore', timeout: Math.max(1, stopGraceMs),
    });
    treeStopped = result.status === 0;
  }
  // Keep the direct stop as a fallback when the system tool is unavailable or times out.
  if (!treeStopped) {
    try { child.stdin.end(); } catch {}
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill();
    } catch {}
  }
  setTimeout(() => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {}
    cleanupAndExit();
  }, 3000).unref?.();
}

function cleanupAndExit() {
  if (cleanedUp) return;
  cleanedUp = true;
  try { fs.unlinkSync(leaseFile); } catch {}
  if (process.platform !== 'win32') { try { fs.unlinkSync(socketPath); } catch {} }
  try { server.close(); } catch {}
  try { answerServer?.close(); } catch {}
  process.exit(0);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => terminateChild());
}

let child = null;
function startChild() {
  const childEnv = { ...env, ...(rPipeName ? { RHO_KERNEL_ANSWERS: rPipeName } : {}) };
  child = spawn(program, args, { cwd, ...ownGroup, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: childEnv });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => pushEvent('stdout', chunk));
  child.stderr.on('data', chunk => pushEvent('stderr', chunk));
  child.stdin.on('error', () => {});
  if (answerServer) {
    answerServer.on('connection', sock => {
      answerServer.close();
      sock.setEncoding('utf8');
      sock.on('data', chunk => pushEvent('answers', chunk));
    });
  } else if (child.stdio[3]) {
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', chunk => pushEvent('answers', chunk));
  }
  child.on('error', err => {
    pushEvent('error', { code: err.code ?? null, message: err.message });
  });
  child.on('close', (code, signal) => {
    childExited = { code, signal };
    pushEvent('exit', { code, signal });
    try { fs.unlinkSync(leaseFile); } catch {}
    if (terminating && !activeClient) { cleanupAndExit(); return; }
    // Give an attached or reconnecting client a brief moment to read the exit event.
    setTimeout(() => cleanupAndExit(), activeClient ? 250 : 1500).unref?.();
  });
}

const server = net.createServer(socket => {
  socket.setEncoding('utf8');
  let authed = false;
  let buf = '';
  const authTimer = setTimeout(() => { if (!authed) socket.destroy(); }, 5000);
  socket.on('data', chunk => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!authed) {
        const candidate = Buffer.from(String(msg?.auth ?? ''), 'utf8');
        if (candidate.length !== tokenBuf.length || !timingSafeEqual(candidate, tokenBuf)) {
          socket.destroy();
          return;
        }
        authed = true;
        clearTimeout(authTimer);
        clearTimeout(detachTimer);
        if (activeClient && activeClient !== socket) {
          try { activeClient.destroy(); } catch {}
        }
        activeClient = socket;
        if (!terminating && fs.existsSync(leaseFile)) writeLease(null);
        const fromSeq = Number.isInteger(msg.fromSeq) ? msg.fromSeq : 0;
        socket.write(JSON.stringify({ seq: 0, stream: 'attached', sessionId, lastRunId, pid: child?.pid ?? null,
          firstSeq: seqEvents[0]?.entry.seq ?? seqCounter + 1, throughSeq: seqCounter }) + '\n');
        for (const item of seqEvents) {
          if (item.entry.seq > fromSeq) socket.write(JSON.stringify(item.entry) + '\n');
        }
        continue;
      }
      if (activeClient !== socket) continue;
      if (msg.op === 'write' && typeof msg.data === 'string' && child && !childExited) {
        if (typeof msg.runId === 'string') lastRunId = msg.runId;
        child.stdin.write(msg.data);
      } else if (msg.op === 'ack' && Number.isInteger(msg.seq)) {
        while (seqEvents.length && seqEvents[0].entry.seq <= msg.seq && seqEvents[0].entry.stream !== 'exit') {
          bufferedBytes -= seqEvents.shift().size;
        }
      } else if (msg.op === 'endStdin' && child && !childExited) {
        try { child.stdin.end(); } catch {}
      } else if (msg.op === 'stop') {
        terminateChild();
      }
    }
  });
  socket.on('close', () => {
    clearTimeout(authTimer);
    if (activeClient === socket) {
      activeClient = null;
      if (childExited || terminating) cleanupAndExit();
      else {
        if (fs.existsSync(leaseFile)) writeLease(new Date().toISOString());
        armDetachTimer();
      }
    }
  });
  socket.on('error', () => {});
});

// Watch lease file, project folder, and ephemeral owner state while detached:
// if any of them was deleted, stop the supervised runner and remove its socket cleanly.
const watchTimer = setInterval(() => {
  if (activeClient || childExited || terminating) return;
  if (!fs.existsSync(leaseFile)) { terminateChild(); return; }
  if (projectRoot && !fs.existsSync(projectRoot)) { terminateChild(); return; }
  if (ephemeralOwnerState && ownerStateDir && !fs.existsSync(ownerStateDir)) { terminateChild(); return; }
}, 2000);
watchTimer.unref?.();

async function main() {
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    try { fs.unlinkSync(socketPath); } catch {}
  }
  if (answerServer) {
    await new Promise((resolve, reject) => { answerServer.once('error', reject); answerServer.listen(rPipeName, resolve); });
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  if (process.platform !== 'win32') { try { fs.chmodSync(socketPath, 0o600); } catch {} }
  startChild();
  writeLease(startedAt);
  armDetachTimer();
}

main().catch(() => cleanupAndExit());
