import { type GroupSignal, run, signalGroup as signal, system32 } from './group-signals.js';
export { ownGroup, type GroupSignal, groupAlive } from './group-signals.js';

// Some Windows images have no PowerShell. Only a missing executable proves
// that no event was raised. Use the host's Python in isolated mode in that
// case, never a path read from a project or a saved session.
const pythonCtrlC = `import ctypes, os, sys, time
k = ctypes.windll.kernel32
pid = int(sys.argv[1])
k.FreeConsole()
if not k.AttachConsole(pid) or not k.SetConsoleCtrlHandler(None, True):
    sys.exit(1)
ids = (ctypes.c_ulong * 1024)()
n = k.GetConsoleProcessList(ids, len(ids))
if n > len(ids) or pid not in ids[:n] or not k.GenerateConsoleCtrlEvent(0, 0):
    sys.exit(1)
time.sleep(0.1)
k.FreeConsole()
print(*(p for p in ids[:n] if p != os.getpid()))`;

export function signalGroup(pid: number, name: GroupSignal, { members, python, timeoutMs }: {
  members?: number[]; python?: string; timeoutMs?: number;
} = {}) {
  return signal(pid, name, {
    members, ctrlC: !!python, timeoutMs,
    async onInterruptFailure(missing, timeout) {
      if (missing && python) {
        const result = await run(python, ['-I', '-S', '-c', pythonCtrlC, String(pid)], timeout, system32('.'));
        if (result.ok) return result.out;
      }
      throw new Error('Windows interrupt delivery is unconfirmed.');
    },
  });
}
