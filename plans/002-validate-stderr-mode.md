# 002 — Reject unsupported stderr modes at attachment, not during output

P1 · bug · S · low risk · no dependencies · planned at `2901261`, 2026-12-08.

**Executor:** Use a separate checkout (suggested branch `advisor/002-validate-stderr-mode`). Follow each gate. Do not commit, push, publish or change adapters unless separately authorized. Update only your row in `plans/README.md` when finished unless a reviewer owns the index.

## Decision and current state

`attachAgentStdio` is a public helper for a caller-owned Node child. It promises a byte-bounded diagnostic tail and optionally delivers decoded UTF-8 text. Require stderr to be an unencoded, non-object-mode byte stream for the lifetime of the attachment. Raw pipes from `spawn` already satisfy this. Reject unsupported modes synchronously **before adding listeners**. Do not quietly re-encode strings: decoded text may no longer correspond to the original bytes. This is a deliberate choice of fail-fast validation over supporting every `Readable` configuration.

In `src/index.ts:103–123` the parameter is `Pick<ChildProcess, "stdin" | "stderr">`, but the handler assumes:

```ts
stderr?.on("data", (chunk: Buffer) => {
  if (tailLimit) {
    tail = chunk.length >= tailLimit
      ? Buffer.from(chunk.subarray(-tailLimit))
      : Buffer.concat([tail.subarray(Math.max(0, tail.length + chunk.length - tailLimit)), chunk]);
```

A valid Node stderr on which the caller has already called `setEncoding('utf8')` emits strings; with default options the current code raises a type error **from the data event**, not when the caller can catch an attachment error. `startAgentProcess` uses freshly piped stdio. Do not change it. `tests/process.test.mjs:138–159` tests split UTF-8 sequences with raw input and capture disabled; keep that test unchanged. Match this file's `node:test` and `node:assert/strict` conventions.

**Compatibility evidence (source inspection, not end-to-end testing):** In `pi-agy@0.10.3`, `extensions/lib/provider-driver.ts:592–627` requests three pipes and passes that child directly to `attachAgentStdio` without setting a stderr encoding. `pi-vibe-acp@0.5.3` (`extensions/lib/acp-client.ts:196`) and Claude `a9413eb` (`src/claude-cli.ts:1109`) use `startAgentProcess`, whose internal spawn and attachment have no intervening adapter callback. Claude's other `setEncoding` calls are not on this worker. A local Node child with these pipe options reported `stderr.readableEncoding === null` and `stderr.readableObjectMode === false`. These observations support the proposed guard for the three intended consumers, not for every downstream use of this public API. If auditing a newer consumer, trace the same child from spawn to attachment; a repository-wide match for `setEncoding` alone is not evidence of incompatibility.

## Scope and preflight

Only edit `attachAgentStdio` and its JSDoc in `src/index.ts`, add focused tests to `tests/process.test.mjs`, and document the attachment precondition in `README.md`. No stdin changes, ownership transfer, encoding resets, new protocol logic, ring buffer, or logging of stderr. No package/CI/adapter changes.

1. Run `git status --short` and `git diff --stat 2901261..HEAD -- src/index.ts tests/process.test.mjs README.md`. Compare the target code above if paths changed; unrelated shutdown edits are fine. Stop on conflicting stdio changes.
2. In a clean executor checkout run `npm ci --ignore-scripts`, `npm run check`, `npm test` (all exit 0; platform-specific skips are expected). `npm test` builds; direct node tests import `../dist/index.js`. There is no separate lint command.

## Steps and tests

1. **Write a failing boundary test** called `attachAgentStdio rejects unsupported stderr before installing listeners`. Import `attachAgentStdio` alongside `startAgentProcess`, and use local `PassThrough` instances from `node:stream` for stdin/stderr (no vendor binary). Table cases: `stderr.setEncoding('utf8')`, and `new PassThrough({objectMode:true})`. Use one case with tail capture disabled so validation doesn't depend on options. Record initial listener counts for stdin `error` and stderr `data`/`end`. Require `assert.throws` *during attach* with `TypeError` and a stable message mentioning stderr and byte mode; compare listener counts afterwards. Destroy local streams in `finally`. Do not deliberately send data to an invalid live worker.
   - Run `npm run build`, then `node --test --test-name-pattern='attachAgentStdio' tests/process.test.mjs`. Expect failure for a missing synchronous exception, not for unhandled stream errors.
2. **Validate once at the boundary.** After validating the tail size and before registering even the stdin listener, check public Node `readableEncoding` and `readableObjectMode` when `stderr` is non-null. Throw the documented `TypeError` for a preconfigured text or object stream. Preserve null stderr, default byte buffers, the UTF-8 `StringDecoder` and the existing byte tail. Do not inspect private stream state or change the caller's encoding. Document that the caller must attach before setting an encoding and must keep the stream in byte mode; no promise of detecting later caller mutation. Keep the current prohibition on throwing from the optional observer.
   - `npm run check`, `npm run build`, and the focused test from step 1 must all pass.
3. **Prove compatible inputs remain compatible.** Add a positive `attachAgentStdio` test delivering split raw UTF-8 bytes with both observer and bounded tail enabled. Assert joined observer text equals the full original and the tail matches the known final bytes; pick a byte-aligned suffix so the test doesn't invent a new truncation policy. Also check `attachAgentStdio({stdin:null,stderr:null}).stderrTail()` returns `''`. Keep observable error text generic; do not include captured output.
   - `node --test --test-name-pattern='attachAgentStdio' tests/process.test.mjs`, `npm run check`, `npm test`, `npm pack --dry-run`, and `git diff --check` all exit 0. Check `git status --short` against scope.

**Done:** an unsupported stream is rejected before listener registration, the raw and missing-stream cases pass, and the requirement is visible to an adapter author. No changes to the exported types or the default stream's output. Mark the index row DONE and report gates actually run.

**Stop and report** if a known consumer intentionally needs pre-decoded streams, if validation needs private Node internals, if the red test can't distinguish attach-time and event-time failures, or if a verification step repeatedly fails for an unrelated reason. Do not add adapter shims. Future reviews must distinguish stored raw bytes from decoded observer text; optimizing tail allocation is a separate, measurement-driven decision.
