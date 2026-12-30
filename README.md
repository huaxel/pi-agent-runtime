# Pi Agent Runtime

A small subprocess foundation and Agent Client Protocol (ACP) client for
[`pi-claude-code`](https://github.com/huaxel/pi-claude-code),
[`pi-vibe-acp`](https://github.com/huaxel/pi-vibe-acp), and
[`pi-agy`](https://github.com/huaxel/pi-agy). It does not import Pi or interpret
a vendor's `stream-json` frames. The caller chooses the executable, cwd and
environment.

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

## ACP client

`@juanbenjumea/pi-agent-runtime/acp` is the shared stdio JSON-RPC client for
Agent Client Protocol agents. It owns framing, request settlement, session
lifecycle, streamed updates, permission requests, deferred client tools, and
process teardown; vendor policy (model/mode choice, deny rules, prompt
contents) stays with the adapter.

```ts
import { AcpClient, supportsSessionClose } from "@juanbenjumea/pi-agent-runtime/acp";

const acp = new AcpClient({
  command: "agy",
  args: ["acp"],
  cwd,
  onSessionUpdate: (sessionId, update) => { /* render text, tool calls, usage */ },
  onPermissionRequest: (request) => ({ outcome: { outcome: "cancelled" } }),
});
const init = await acp.initialize({ name: "my-adapter", version: "1.0.0" });
const session = await acp.newSession(cwd);
const result = await acp.prompt(session.sessionId, "hello");
await acp.dispose();
```

- Every request settles once: response, timeout, abort (with `session/cancel`
  grace), agent exit, or dispose.
- `prompt()` rejects `signal` aborts with `AcpAbortError` after sending
  `session/cancel`; if the agent answers `stopReason: "cancelled"` inside the
  grace window, the result resolves normally.
- `onClientTool` can return `"deferred"` to answer a filesystem/terminal
  request later through `deferred.settle()`, which is how an adapter parks a
  tool call without blocking the read loop.
- `supportsSessionClose(init)` gates `closeSession` on the agent advertising it;
  `supportsImagePrompt(init)` gates sending `AcpContentBlock[]` image blocks to
  `prompt()`.
- `newSession()` and `loadSession()` accept `mcpServers?: AcpMcpServer[]`, and
  `authenticate(methodId, meta?)` forwards optional `_meta`.
- `request<T>()`, `onNotification`, and `touchActivity(sessionId)` provide
  extension escape hatches so adapters can handle vendor `_`-prefixed methods
  and notifications without forking `AcpClient`.
- `resolveCommand(command, fallback)`, `parseAgentVersion(output)`, and
  `detectAgentVersion({ command, args, env, timeoutMs }, signal)` cover the
  adapter-side launch helpers: blank overrides fall back, `--version` probes
  are cached per command/args/PATH, never throw on failure, and cancel their
  child when every waiter aborts. `readEnvVar(env, name, platform)` from the
  main entrypoint handles Windows `Path`/`PATH` casing on spread env copies.

## MCP bridge primitives

`@juanbenjumea/pi-agent-runtime/mcp` provides the shared Streamable HTTP MCP
server slice and tool-projection helpers used by Pi bridge adapters:

- `McpServer` and `StreamableHTTPServerTransport` handle JSON-RPC 2.0 dispatch
  (`initialize`, `ping`, `tools/list`, `tools/call`), session ids, JSON/SSE
  framing, text and image content blocks, and bounded batch sizes without
  pulling in the full MCP SDK dependency tree.
- `projectBridgeTools(sources, { reserved, exclude, maxTools })`,
  `normalizeBridgeInputSchema(schema)`, and `bridgeToolsFingerprint(tools)`
  sanitize host tool names into MCP-safe identifiers, rename collisions with
  bridge built-ins, unwrap unambiguous root schema compositions without
  discarding ambiguous `oneOf`/`anyOf` roots, and sort the catalog so tool-order
  permutations do not invalidate prompt caches.
- `startMcpBridge(options)` runs the hardened loopback bridge: 127.0.0.1 bind,
  exact Host and per-bridge token checks, bounded body and structural input
  budget, MCP session table with optional cap and idle reaping, and the
  park/escalate/poll loop (`bridge_poll_result`). Adapters supply their tools
  and optional synchronous built-ins via `extraTools`; oversized results can be
  retained and served through `bridge_read_result` when `resultPaging` is set.
  The returned handle exposes `descriptor` (for an ACP `mcpServers` entry),
  `setTools`, `setParkHandler`, `completePark`, `failAllParks`, `discardParks`,
  `reapIdleSessions`, and `close`. Adapters can also choose a token header and
  bind port, append usage hints through `toolDescription`, and filter the
  advertised catalog with `filterAdvertisedTools`.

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

An adapter that has to keep reading after an oversized record — the `agy` driver
discards the rest of the line and continues the stream — cannot use this reader:
a framing failure ends the iteration. Keep that recovery in the adapter.

## Terminating a worker tree

`killProcessTree(child, { graceMs, killWaitMs })` reaches the worker and the
tools it started. Node's `signal` and `timeout` spawn options only reach the
direct child, so a nested tool keeps running, and keeps writing files, after the
adapter has reported cancellation; launch the worker detached and this addresses
its group instead. `graceMs` sends `SIGTERM` and kills after that grace when the
group is still there (`0` kills at once); `killWaitMs` bounds the Windows
`taskkill /T /F` helper before it falls back to the direct child.

It is best effort and returns before the child is gone: an exited worker, a
vanished group, and a refused signal are all silent. Observe the outcome through
`close` or your own deadline. `signalProcessTree(child, signal)` is the same
primitive for one signal. Neither reaches a descendant that left the group, and
neither is a sandbox.

## Keeping a warm worker

`new IdleReaper({ idleMs, onIdle, ownsWork })` holds the idle clock for warm
workers. `arm(key, token)` starts it, `forget(key)` cancels it, and `clear()`
stops all of them; the reaper stores no worker state and closes nothing itself.
Two rules are enforced rather than left to each adapter: a token whose
`ownsWork` returns true is never reaped (the clock re-arms, so the worker closes
after the work that justified keeping it), and a timer armed for a replaced
token does nothing when it fires late. Set `idleMs` to `0` to disable reaping.

The lifetime belongs to the upstream prompt cache the worker sits in front of,
not to the process: it starts when the worker goes idle, restarts on each use,
and ends when the cache would have expired anyway.

`evictLeastRecent(entries, { age, canEvict })` removes and returns the least
recently used entry that may be evicted. A pool at its cap should close an idle
worker this way rather than reject the next one.

## Fingerprints

`canonicalJson(value)` sorts object keys; `digest(value)` is the SHA-256 of that
text; `textFingerprint(text)` is a length-prefixed digest for a block of text.
Adapters use them to fingerprint a launch profile and to store a comparison of
a system prompt without storing the prompt.

Key order is by UTF-16 code unit, not `localeCompare`: a locale-dependent
ordering would make the same settings hash differently on two machines, and the
mismatch reads as a configuration change — the warm worker is replaced and its
prompt cache is lost.

## Transcript sync and reuse

`anchorOf(messages)` computes a count and canonical digest of conversational
(non-system) messages. `decideReuse(sync, current, { instructionsReplenishable })`
decides whether a warm worker can continue with a `{ kind: "delta", from }`
prompt or must rebuild with `{ kind: "full", reason }` (`no-completed-turn`,
`instructions-changed`, `catalog-changed`, `history-rewritten`, or
`no-new-message`). Setting `instructionsReplenishable: true` lets an adapter
keep the warm conversation across a system-prompt change and receive
`instructionsChanged: true` on the delta decision.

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

[`pi-vibe-acp`](https://github.com/huaxel/pi-vibe-acp) uses `startAgentProcess` for its ACP connection and [`pi-agy`](https://github.com/huaxel/pi-agy) uses
`attachAgentStdio` for its conversation worker. [`pi-claude-code`](https://github.com/huaxel/pi-claude-code) does not depend
on this package yet: it owns its own launch, Windows shim escaping, and
teardown, and `killProcessTree` (0.3.0) is the piece that would let it drop its
copy. Each adapter that does depend here pins an exact published runtime
version. Before bumping that pin,
run `scripts/check-consumer-packs.sh` against the three adapter checkouts and
the Claude and Vibe initialize-only smoke checks in the target profile. One
adapter can verify a published pin on its own with
`--from-registry --adapter <claude|vibe|agy> <checkout>`; the three-checkout
form remains the gate when the whole set moves together. Neither form sends a
model prompt.
Transcript ownership, session reuse, permissions, and retries stay in the adapters.
