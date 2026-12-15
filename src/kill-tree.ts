import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

export interface KillTreeOptions {
  /**
   * On POSIX, how long a signalled group has to leave after `SIGTERM` before it
   * is killed. `0` sends `SIGKILL` immediately.
   */
  graceMs?: number;
  /** Bound on the Windows `taskkill` helper before falling back to the direct child. */
  killWaitMs?: number;
}

function nonnegative(value: number, name: string, maximum = 2_147_483_647): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new RangeError(`Invalid ${name}`);
  return value;
}

function alive(child: ChildProcess): child is ChildProcess & { pid: number } {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

/**
 * Signal a worker and, on POSIX, the process group it leads.
 *
 * Best effort: a worker that already exited, a group that no longer exists, and
 * a signal the platform refuses are all silent. Callers use this on teardown
 * paths where throwing would turn a cleanup into a failure, and the outcome
 * they care about — did the child go away — is observable through `exit`/`close`
 * and the caller's own deadline.
 *
 * A child spawned without `detached` leads no group, so `-pid` fails with
 * `ESRCH` while the child itself is still signalable. Falling back to the
 * direct child keeps this helper correct for both launch styles; it is not a
 * way to reach descendants of a non-detached child, which have no group to
 * address.
 */
export function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!alive(child)) return;
  if (process.platform === "win32") {
    try {
      child.kill(signal);
    } catch {
      // Exited between the check and the call.
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
  }
  try {
    child.kill(signal);
  } catch {
    // Exited between the check and the call.
  }
}

/**
 * Terminate a worker and the tools it started, then return.
 *
 * Node's `signal` and `timeout` spawn options only reach the direct child, so a
 * nested tool keeps running — and keeps writing files — after the adapter has
 * reported cancellation. Launching the worker `detached` so it leads a group is
 * the adapter's decision; this function addresses that group on POSIX and uses
 * `taskkill /T` on Windows.
 *
 * Not a sandbox, and not a substitute for waiting: it returns before the child
 * is gone, and it cannot reach a descendant that left the group.
 */
export function killProcessTree(child: ChildProcess, options: KillTreeOptions = {}): void {
  const graceMs = nonnegative(options.graceMs ?? 0, "graceMs");
  const killWaitMs = nonnegative(options.killWaitMs ?? 2_500, "killWaitMs");
  if (!alive(child)) return;
  if (process.platform === "win32") {
    forceWindows(child, killWaitMs);
    return;
  }
  if (graceMs > 0) {
    signalProcessTree(child, "SIGTERM");
    const escalate = setTimeout(() => {
      if (alive(child)) signalProcessTree(child, "SIGKILL");
    }, graceMs);
    escalate.unref?.();
    return;
  }
  signalProcessTree(child, "SIGKILL");
}

/**
 * Terminate the Windows process tree with `taskkill /T /F`, falling back to the
 * direct child when the system executable is missing or reports failure.
 *
 * The taskkill path is resolved from `SystemRoot` rather than searched for, so
 * a project directory or a `PATH` entry cannot substitute its own executable.
 */
function forceWindows(child: ChildProcess & { pid: number }, killWaitMs: number): void {
  const systemRoot = process.env.SystemRoot;
  const fallback = () => {
    try {
      if (alive(child)) child.kill();
    } catch {
      // Already gone.
    }
  };
  if (!systemRoot || !win32.isAbsolute(systemRoot)) {
    fallback();
    return;
  }
  const taskkill = win32.join(systemRoot, "System32", "taskkill.exe");
  const task = spawn(taskkill, ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
  const deadline = setTimeout(() => {
    task.kill();
    fallback();
  }, killWaitMs);
  task.once("error", fallback);
  task.once("exit", (code) => {
    if (code !== 0) fallback();
  });
  task.once("close", () => clearTimeout(deadline));
  task.unref();
}
