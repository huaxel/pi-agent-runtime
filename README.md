# Pi Agent Runtime

A small subprocess foundation for `pi-claude-code`, `pi-vibe-acp`, and
`pi-agy`. It does not import Pi, speak ACP, or interpret a vendor's
`stream-json` frames. The caller chooses the executable, cwd and environment.

```ts
import { startAgentProcess } from "@juanbenjumea/pi-agent-runtime";

const worker = startAgentProcess("vibe-acp", [], { cwd: process.cwd(), env: process.env });
// Attach a protocol reader to worker.stdout and send that protocol's JSON frames.
await worker.stop();
```

- `write(frame, { signal })` sends a single JSON line and reports pipe errors
  through its promise. Aborting stops waiting; it cannot retract queued bytes.
  Callers own turn queues and must drain stdout.
- `closed` resolves with the exit status (or spawn error) after stdio drains;
  `stderrTail()` returns a byte-bounded diagnostic tail that may include private
  vendor output. Do not log it automatically.
- `stop()` closes stdin, waits briefly, and on POSIX tries SIGTERM before
  SIGKILL. A forced stop skips the graceful path. POSIX children are launched
  in their own process group. Call `stop()` on host teardown: detached workers
  can outlive the host. The helper does not signal a group after observing its
  leader exit, and cannot contain descendants that leave the group. On Windows
  a forced stop uses `taskkill /T /F` with a direct-child fallback. Windows shell
  shim parsing stays with the caller. This is not a sandbox.
- A launch signal prevents a spawn if already aborted. In-flight cancellation
  is up to the adapter: an ACP adapter can cancel one session in-band; a
  stream-json adapter can stop and recycle its subprocess.

An adapter that needs a different shutdown policy can attach `attachAgentStdio`
exactly once to a spawned child and keep ownership of launching, stdout,
and termination. The agy prototype uses this path to retain its existing
post-exit process-group cleanup behavior.

## Verification

```sh
npm ci
npm run check
npm test
node scripts/smoke.mjs claude vibe  # optional, against installed binaries
npm pack --dry-run
```

The local tests cover both wire shapes, large writes, bounded diagnostics,
shutdown escalation, and POSIX process-group teardown using real subprocesses.
On Windows they also check that forced stop kills an actual descendant, not
just the worker. The CI workflow runs the suite on Linux, macOS, and Windows.
The optional smoke check sends only each CLI's initialize frame, not a model
prompt. The deadline bounds how long a nonresponsive CLI can block the check.

## Adoption

The isolated prototypes use the packaged runtime for Claude's worker and
Vibe's ACP connection, and the stdio helpers for agy's conversation worker.
No installed extension depends on it yet. Before promotion, verify native
Windows teardown and installation from the chosen reproducible package source.
Run the Claude and Vibe initialize-only smoke checks in the target profile.
Transcript ownership, session reuse, permissions, and retries stay in the adapters.
