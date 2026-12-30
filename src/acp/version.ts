/**
 * Agent binary command and version probing shared by ACP adapters.
 *
 * Adapters need the agent's version before choosing launch options, but a
 * version probe must not throw, hang, or keep a cancelled child alive when the
 * caller's signal aborts. Probes are shared per command/args/PATH so concurrent
 * callers spawn one `--version` process.
 */

import { spawn } from "node:child_process";

import { readEnvVar } from "../env.js";
import { AcpAbortError } from "./client.js";

export const DEFAULT_VERSION_PROBE_TIMEOUT_MS = 3_000;
const MAX_VERSION_OUTPUT_CHARS = 8_192;

/** Command to spawn. A blank override means "not set", not "spawn nothing". */
export function resolveCommand(command?: string, fallback = ""): string {
  return command?.trim() || fallback;
}

/** Parse a semver-looking agent version from `--version` output. */
export function parseAgentVersion(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = /\bv?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/.exec(output);
  return match ? match[0].replace(/^v/, "") : undefined;
}

/** One in-flight `--version` probe, shared by every caller asking for it. */
interface VersionProbe {
  promise: Promise<string | undefined>;
  /** Callers still awaiting this probe. */
  waiting: number;
  /** Abort the child once no caller is waiting on it. */
  cancel(): void;
}

const versionProbes = new Map<string, VersionProbe>();

export interface DetectAgentVersionOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * Ask the agent binary for its version (`--version`), cached per command,
 * arguments, and PATH. Never throws except on abort: an unknown or old agent
 * reports `undefined`. With a signal, the wait ends on abort; the probe keeps
 * running for any other caller waiting on it, and stops once nobody is left.
 */
export function detectAgentVersion(
  options: DetectAgentVersionOptions,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return Promise.reject(new AcpAbortError("initialize"));
  const probe = startVersionProbe(options);
  probe.waiting += 1;
  if (!signal) {
    return probe.promise.finally(() => {
      probe.waiting -= 1;
    });
  }
  return new Promise((resolve, reject) => {
    let done = false;
    const leave = (): void => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      probe.waiting -= 1;
      if (probe.waiting === 0) probe.cancel();
    };
    const onAbort = (): void => {
      leave();
      reject(new AcpAbortError("initialize"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    probe.promise.then(
      (version) => {
        leave();
        resolve(version);
      },
      (error: unknown) => {
        leave();
        reject(error);
      },
    );
  });
}

function startVersionProbe(options: DetectAgentVersionOptions): VersionProbe {
  const command = options.command;
  const args = [...(options.args ?? []), "--version"];
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS;
  const key = JSON.stringify([command, options.args ?? [], readEnvVar(env, "PATH") ?? null]);
  const cached = versionProbes.get(key);
  if (cached) return cached;
  let settled = false;
  let stdout = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const promise = new Promise<string | undefined>((resolve) => {
    const finish = (value?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish(undefined);
      return;
    }
    timer = setTimeout(() => {
      child?.kill();
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_VERSION_OUTPUT_CHARS) stdout += chunk.toString();
    });
    child.once("error", () => finish(undefined));
    child.once("close", (code) => {
      finish(code === 0 ? parseAgentVersion(stdout) : undefined);
    });
  });
  const probe: VersionProbe = {
    promise,
    waiting: 0,
    cancel() {
      if (settled) return;
      child?.kill();
      // A later caller must not join a probe that was cancelled.
      if (versionProbes.get(key) === probe) versionProbes.delete(key);
    },
  };
  versionProbes.set(key, probe);
  return probe;
}
