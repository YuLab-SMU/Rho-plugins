// A POSIX server played by Git Bash on Windows. Only the two fixture clients
// call this module. Their login scripts, setup, runner uploads and file commands
// still travel through the same SSH or serverctl argument and stream boundary.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const home = process.env.RHO_TEST_HOME;

exports.launch = (shell, args, env) => {
  const bin = path.join(process.env.ProgramFiles, 'Git', 'bin');
  const command = args.at(-1);
  // Git Bash cannot signal a Windows console by POSIX process group. Deliver
  // this request to the fixture's own runner, which knows its live child.
  const signal = command.match(/ps -o pgid= -p (\d+).*kill -(INT|TERM|KILL) /);
  if (signal) {
    fs.writeFileSync(path.join(home, signal[1] + '.signal'), 'SIG' + signal[2]);
    process.exit(0);
  }
  // Supply the two SSH streams without asking Windows R to open /dev/fd/3.
  args[args.length - 1] = command.replace(/exec (Rscript|python3) "\$f" "\$PWD" 3>&1 1>&2/,
    'exec node "$RHO_TEST_RELAY" $1 "$f" "$PWD"');
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path');
  env[key] = path.join(bin, '../usr/bin') + ';' + bin + ';' + env[key];
  env.RHO_TEST_RELAY = __filename.replaceAll('\\', '/');
  env.CHERE_INVOKING = '1';
  return spawn(path.join(bin, shell + '.exe'), args, { windowsHide: true, stdio: 'pipe', env });
};

if (require.main === module) {
  const [, , program, script, folder] = process.argv;
  const env = { ...process.env };
  const isR = program === 'Rscript';
  const pipe = '\\\\.\\pipe\\rho-test-' + require('node:crypto').randomUUID();
  let server;
  const start = async () => {
    let executable = process.env.RHO_PYTHON || 'python';
    if (isR) {
      // The login starts in C. Native Windows R needs the system locale
      // in place of the POSIX locale selected for the remote interpreter.
      for (const key of ['LANG', 'LC_CTYPE', 'LC_ALL']) delete env[key];
      const { windowsRscript } = await import('../../plugins/kernel/dist/windows-rscript.js');
      executable = await windowsRscript('Rscript');
      env.RHO_KERNEL_ANSWERS = pipe;
    }
    const child = spawn(executable, [script, folder],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    process.stdin.pipe(child.stdin);
    child.stdin.on('error', () => {});
    child.stdout.pipe(process.stderr);
    child.stderr.pipe(process.stderr);
    if (!isR) child.stdio[3].pipe(process.stdout);
    const flag = path.join(home, child.pid + '.signal');
    const timer = setInterval(async () => {
      if (!fs.existsSync(flag)) return;
      const name = fs.readFileSync(flag, 'utf8');
      if (!['SIGINT', 'SIGTERM', 'SIGKILL'].includes(name)) return;
      fs.unlinkSync(flag);
      const { signalGroup } = await import('../../plugins/kernel/dist/process-group.js');
      if (child.exitCode === null && child.signalCode === null)
        await signalGroup(child.pid, name, { ctrlC: !isR });
    }, 30);
    child.on('close', code => {
      clearInterval(timer);
      if (server?.listening) server.close();
      process.stdin.unpipe();
      process.stdin.pause();
      process.exitCode = code ?? 1;
    });
  };
  if (!isR) start();
  else {
    server = net.createServer(socket => {
      server.close();
      socket.pipe(process.stdout);
    });
    server.listen(pipe, start);
  }
}
