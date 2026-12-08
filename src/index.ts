import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";
import { Buffer } from "node:buffer";
import { win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { clearTimeout, setTimeout } from "node:timers";

export interface AgentStdioOptions {
  stderrTailBytes?: number;
  /** Optional UTF-8 stderr observer. The callback must not throw. */
  onStderr?: (chunk: string) => void;
}

export interface AgentProcessOptions extends AgentStdioOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Only for a native command-line host whose arguments are already escaped. */
  windowsVerbatimArguments?: boolean;
  /** Gates launch only; callers decide whether an in-flight turn can be cancelled in-band. */
  signal?: AbortSignal;
}

export interface StopOptions {
  /** Allow a cooperative process to exit on EOF, then try SIGTERM on POSIX. */
  graceful?: boolean;
  graceMs?: number;
  killWaitMs?: number;
}

export type Exit = { code: number | null; signal: NodeJS.Signals | null; error?: Error };

export interface AgentStdio {
  stderrTail(): string;
  /** Writes one JSON line; the protocol/shape and turn cancellation belong to the caller. */
  write(frame: unknown, options?: { signal?: AbortSignal }): Promise<void>;
}

export interface AgentProcess extends AgentStdio {
  readonly stdout: Readable;
  /** Settles once the subprocess has exited and its stdio has closed. */
  readonly closed: Promise<Exit>;
  /** Whether the child is still accepting frames. A write can still race process exit. */
  readonly writable: boolean;
  readonly exitCode: number | null;
  /** Stop once. A later immediate stop escalates an in-progress graceful shutdown. */
  stop(options?: StopOptions): Promise<Exit>;
}

function nonnegative(value: number, name: string, maximum = 2_147_483_647): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new RangeError(`Invalid ${name}`);
  return value;
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function alive(child: ChildProcessWithoutNullStreams): child is ChildProcessWithoutNullStreams & { pid: number } {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

function signalProcess(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!alive(child)) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function forceProcess(child: ChildProcessWithoutNullStreams, deadlineMs: number): void {
  if (!alive(child)) return;
  if (process.platform !== "win32") {
    signalProcess(child, "SIGKILL");
    return;
  }
  // Don't look for taskkill in the current project or on PATH. If the
  // system executable is unavailable, terminate the direct child instead.
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !win32.isAbsolute(systemRoot)) {
    child.kill();
    return;
  }
  const taskkill = win32.join(systemRoot, "System32", "taskkill.exe");
  const task = spawn(taskkill, ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
  const fallback = () => { if (alive(child)) child.kill(); };
  const deadline = setTimeout(() => { task.kill(); fallback(); }, deadlineMs);
  task.once("error", fallback);
  task.once("exit", (code) => { if (code !== 0) fallback(); });
  task.once("close", () => clearTimeout(deadline));
  task.unref();
}

/** Attach once to a spawned child when the adapter owns its launch and teardown. */
export function attachAgentStdio(
  { stdin, stderr }: Pick<ChildProcess, "stdin" | "stderr">,
  options: AgentStdioOptions = {},
): AgentStdio {
  const tailLimit = nonnegative(options.stderrTailBytes ?? 8192, "stderrTailBytes");
  let tail = Buffer.alloc(0);
  // Writes report their own errors via callbacks. A later EPIPE when there is
  // no writer (including after stop) must not be an uncaught stream error.
  stdin?.on("error", () => {});
  const stderrObserver = options.onStderr;
  const decoder = stderrObserver ? new StringDecoder("utf8") : undefined;
  const observeStderr = (text: string | undefined) => { if (text) stderrObserver?.(text); };
  stderr?.on("data", (chunk: Buffer) => {
    if (tailLimit) {
      tail = chunk.length >= tailLimit
        ? Buffer.from(chunk.subarray(-tailLimit))
        : Buffer.concat([tail.subarray(Math.max(0, tail.length + chunk.length - tailLimit)), chunk]);
    }
    observeStderr(decoder?.write(chunk));
  });
  if (decoder) stderr?.once("end", () => observeStderr(decoder.end()));
  return {
    stderrTail: () => tail.toString("utf8"),
    async write(frame, { signal } = {}) {
      if (!stdin?.writable) throw new Error("Agent process stdin is closed");
      signal?.throwIfAborted();
      const line = JSON.stringify(frame);
      if (line === undefined) throw new TypeError("Agent process frame is not serializable as JSON");
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        // This cancels the caller's wait, not bytes already queued to Node.
        const abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        try {
          stdin.write(`${line}\n`, (failure) => {
            signal?.removeEventListener("abort", abort);
            if (failure) reject(failure);
            else resolve();
          });
        } catch (failure) {
          signal?.removeEventListener("abort", abort);
          reject(failure);
        }
      });
    },
  };
}

/** Spawn an executable directly; vendor/path resolution and Windows shim escaping are caller policy. */
export function startAgentProcess(command: string, args: readonly string[], options: AgentProcessOptions): AgentProcess {
  // Validate before creating a child, even though the same option is also
  // checked for callers that attach to an existing process.
  nonnegative(options.stderrTailBytes ?? 8192, "stderrTailBytes");
  options.signal?.throwIfAborted();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: process.platform !== "win32",
    windowsHide: true,
    windowsVerbatimArguments: options.windowsVerbatimArguments,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdio = attachAgentStdio(child, options);
  let error: Error | undefined;
  let stopping: Promise<Exit> | undefined;
  let accepting = true;
  let forceRequested = false;
  const closed = new Promise<Exit>((resolve) => {
    child.on("error", (failure: Error) => { error ??= failure; });
    child.once("close", (code, signal) => resolve({ code, signal, ...(error ? { error } : {}) }));
  });

  function force(deadlineMs: number): void {
    if (forceRequested) return;
    forceProcess(child, deadlineMs);
    forceRequested = true;
  }

  return {
    stdout: child.stdout,
    closed,
    get writable() { return accepting && alive(child) && child.stdin.writable; },
    get exitCode() { return child.exitCode; },
    stderrTail: stdio.stderrTail,
    async write(frame, options) {
      if (!accepting) throw new Error("Agent process stdin is closed");
      await stdio.write(frame, options);
    },
    async stop({ graceful = true, graceMs = 750, killWaitMs = 2500 } = {}) {
      nonnegative(graceMs, "graceMs");
      nonnegative(killWaitMs, "killWaitMs");
      accepting = false;
      if (!graceful) force(killWaitMs);
      if (stopping) return stopping;
      stopping = (async () => {
        if (graceful) {
          child.stdin.end();
          const drained = await within(closed, graceMs);
          if (drained) return drained;
          if (process.platform !== "win32" && !forceRequested && alive(child)) {
            signalProcess(child, "SIGTERM");
            const terminated = await within(closed, graceMs);
            if (terminated) return terminated;
          }
        }
        force(killWaitMs);
        const killed = await within(closed, killWaitMs);
        if (killed) return killed;
        // Descendants outside the managed process group may still hold open
        // pipes. Release our descriptors rather than waiting indefinitely.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        throw new Error("Agent process did not close within the shutdown deadline");
      })().catch((failure) => {
        stopping = undefined;
        forceRequested = false;
        throw failure;
      });
      return stopping;
    },
  };
}
