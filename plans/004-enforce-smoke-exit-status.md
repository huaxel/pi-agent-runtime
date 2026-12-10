# Plan 004: Fail the initialize-only smoke check on an abnormal worker exit

> **Executor instructions:** Work in an isolated checkout; show the regression
> fails before fixing it. Update the index after verifying the fix unless the
> reviewer owns the index.
>
> **Drift check:** `git diff --stat d906cd1..HEAD -- scripts/smoke.mjs tests/smoke.test.mjs README.md`.
> Read the current code if it differs; stop if the invariant has already changed.

## Status

- **Priority:** P1 · **Effort:** S · **Risk:** LOW (smoke tooling only; a worker requiring a forced stop will now fail smoke)
- **Depends on:** none
- **Category:** bug / test accuracy
- **Planned at:** `d906cd1`, 2026-12-08

## Why this matters

The smoke command is an initialize-and-teardown check, not just a handshake probe. A local fixture answered a valid Vibe initialize, then exited with code `7`. The existing script printed `vibe: initialize passed; shutdown completed (code 7)` and returned 0. Require a clean exit for green smoke so a crash after a successful handshake cannot validate an adapter or release.

## Current state

`scripts/smoke.mjs:59–68` verifies initialize, then in `finally` clears the deadline, closes the readline interface and awaits `child.stop()`. The success path is:

```js
assert.ok(!exit.error, `${name} failed during shutdown: ${exit.error?.message}`);
const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
console.log(`${name}: initialize passed; shutdown completed (${how})`);
```

`src/index.ts:35` defines `Exit` with nullable `code` and `signal` and optional `error`; don't change it. Match `tests/process.test.mjs`'s `node:test` and strict assertions with local Node workers. `README.md:62–63` promises an initialize-only smoke with no model prompts. Keep the existing Claude/Vibe initialize frames and privacy flags unchanged.

## Commands you will need

| Purpose | Command | Expected result |
|---|---|---|
| Install / build | `npm ci --ignore-scripts && npm run build` | Exit 0 |
| Focused regression | `node --test tests/smoke.test.mjs` | Abnormal-exit test fails before the fix; all tests pass after |
| Gate | `npm run check && npm test && npm pack --dry-run && git diff --check` | Exit 0; platform-only skips allowed |
| Optional installed-CLI verification | `node scripts/smoke.mjs claude vibe` | When binaries are installed, both initialize and exit with code 0; report unavailable binaries rather than replacing them |

## Scope and Git workflow

In scope: `scripts/smoke.mjs`, new `tests/smoke.test.mjs`, `README.md` for the one-line clean-exit requirement, and the index status row. Out of scope: runtime `Exit`/`stop()` semantics, deadlines, protocol parsing, adapter packages, release tooling. Use an isolated branch such as `advisor/004-enforce-smoke-exit-status`. No commit, push, or publication without authorization.

## Steps and test plan

1. Add a `node:test` integration test for the actual smoke entrypoint. Run it in a separate Node process. Avoid shebangs and `.cmd` files, because the runtime deliberately spawns an executable directly and Windows does not run shell shims that way. In the test's child Node process, use `--input-type=module -e` with a short bootstrap: import the default `node:child_process`, save `spawn`, replace it **only** for the test-selected `VIBE_ACP_BIN` command with a spawn of `process.execPath` and `['-e', fixtureCode]`, forward the original spawn options, call `syncBuiltinESMExports()` from `node:module`, then set `process.argv` to run the smoke module with `vibe` and `await import()` its absolute file URL. The fixture waits for one stdin frame, writes a valid response (`{jsonrpc:"2.0",id:1,result:{protocolVersion:1}}` plus LF), and calls `process.exit(code)` in its stdout write callback. Return controlled fixture code `0` or `7`. Assert the bootstrap's stdout and exit status; give the test and subprocess a hard timeout. Do not call a real provider in the test. **Verify:** the code-0 case passes; code-7 case fails because old smoke reports success.
2. Keep the `exit.error` check and reject any nonzero or null exit code, or non-null signal, before the success log. Include `code N` or `signal NAME` in the failure message, not `stderrTail()` or arbitrary stdout. Do not conflate an initialize timeout with a clean exit; leave the initialize checks and teardown `finally` intact. Document that smoke expects a clean process exit. **Verify:** `node --test tests/smoke.test.mjs` passes both cases; abnormal exit has nonzero outer status, a code-7 diagnostic, and no success line. For a POSIX-only signal case, extend the fixture to terminate itself only if the platform supports the chosen test signal; do not make platform-agnostic tests require signal strings on Windows.
3. Run the gate and inspect the diff. If installed CLIs are available, run the initialize-only smoke (no prompts); surface nonzero outcomes, don't weaken the test to hide them. **Verify:** all applicable gates exit 0 or the STOP condition applies.

## Done criteria

- [ ] Abnormal fixture is red on baseline and green after the patch; clean fixture is green both times.
- [ ] No abnormal worker exit produces a success line or a successful smoke status.
- [ ] Full project gate passes, no out-of-scope files changed, index updated.

## STOP conditions and maintenance

Stop if a supported CLI intentionally returns nonzero on ordinary end-of-input and that policy is confirmed. Ask whether to document a vendor-specific expected status rather than silently accepting signals or all nonzero codes. If the bootstrap works only by modifying runtime source or making a real model call, stop and redesign the fixture. The test should assert outcomes and the status/signal text, not an entire stack trace.
