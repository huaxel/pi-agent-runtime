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
  can outlive the host. A second forced `stop()` escalates a shutdown already
  in progress: it wakes the graceful caller's wait and both observe the same
  settlement, bounded by the first forced call's `killWaitMs`. The helper does
  not signal a group after observing its leader exit, and cannot contain
  descendants that leave the group. On Windows
  a forced stop uses `taskkill /T /F` with a direct-child fallback. Windows shell
  shim parsing stays with the caller. This is not a sandbox.
- A launch signal prevents a spawn if already aborted. In-flight cancellation
  is up to the adapter: an ACP adapter can cancel one session in-band; a
  stream-json adapter can stop and recycle its subprocess.

An adapter that needs a different shutdown policy can attach `attachAgentStdio`
exactly once to a spawned child and keep ownership of launching, stdout,
and termination. The agy prototype uses this path to retain its existing
post-exit process-group cleanup behavior.

Attach before setting an encoding on the child's stderr, and keep that stream
in byte mode: the helper stores raw bytes and decodes them itself for `onStderr`.
A stderr stream that already reports an encoding (`setEncoding(...)`) or object
mode throws a `TypeError` during `attachAgentStdio`, before any listener is
installed, rather than failing later from the `data` event. This is checked once
at attach time, so a stream the caller changes afterwards is not revalidated.
A stderr pipe created by `spawn` already satisfies the requirement.

## Reading stdout frames

`readFrames(worker.stdout, { maxFrameBytes, signal })` yields UTF-8 lines
without their LF or CRLF delimiters. Empty lines and a nonempty final line
without LF are yielded. The limit counts raw bytes before LF, including the
CR in CRLF; it applies even if the whole oversized line arrives in one chunk.
`FrameTooLargeError` never includes the frame contents. JSON parsing and the
handling of blank or non-JSON lines stay with the adapter.

Use a byte-mode stream and don't attach a second reader. The iterator yields
one frame at a time; it does not queue decoded frames. It destroys stdout on
abort, framing failure, or early return. The adapter must still stop the worker
when abandoning the connection.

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
prompt, and reports success only when that CLI then exits with code `0` on
end-of-input. A worker that exits nonzero, or is terminated by a signal, fails
the check even if it answered initialize. Because an installed CLI can take
longer than the default 750 ms grace to leave after end-of-input, the smoke
check calls `stop({ graceMs: 3000 })`; that allowance belongs to the check
alone, not to the runtime default. The deadline bounds how long a
nonresponsive CLI can block the check.

## Adoption

`pi-claude-code` uses `startAgentProcess` for its worker, `pi-vibe-acp` for its
ACP connection, and `pi-agy` uses `attachAgentStdio` for its conversation
worker. Each pins an exact published runtime version. Before bumping that pin,
run `scripts/check-consumer-packs.sh` against the three adapter checkouts and
the Claude and Vibe initialize-only smoke checks in the target profile. One
adapter can verify a published pin on its own with
`--from-registry --adapter <claude|vibe|agy> <checkout>`; the three-checkout
form remains the gate when the whole set moves together. Neither form sends a
model prompt.
Transcript ownership, session reuse, permissions, and retries stay in the adapters.
