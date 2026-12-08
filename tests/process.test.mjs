import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { PassThrough } from "node:stream";
import test from "node:test";
import { attachAgentStdio, startAgentProcess } from "../dist/index.js";

const options = { cwd: process.cwd(), env: { ...process.env } };
const run = (source, extra = {}) => startAgentProcess(process.execPath, ["-e", source], { ...options, ...extra });

const shutdownDeadline = /did not close within the shutdown deadline/u;
const settled = (promise) => promise.then(
  (value) => ({ status: "fulfilled", value }),
  (reason) => ({ status: "rejected", reason }),
);

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function pollUntil(predicate, timeoutMs, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`condition not met within ${timeoutMs}ms`);
    await delay(stepMs);
  }
}

// A finite-lived descendant that inherits the leader's output pipes, so the
// worker's `close` stays pending after the leader exits.
const holderSource = (lifetimeMs, { survivesTerm = false } = {}) => `
  ${survivesTerm ? 'process.on("SIGTERM", () => {});' : ""}
  setTimeout(() => process.exit(0), ${lifetimeMs});
  process.stdout.write("holder ready " + process.pid + "\\n");
`;

const leaderSource = (holder, { survivesEof = false } = {}) => `
  const { spawn } = require("node:child_process");
  spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "inherit", "inherit"] }).unref();
  ${survivesEof ? 'process.on("SIGTERM", () => process.exit(0));\n  process.stdin.resume();\n  setInterval(() => {}, 1000);' : "process.stdin.resume();"}
`;

async function readHolder(lines) {
  const [line] = await once(lines, "line", { signal: AbortSignal.timeout(3000) });
  const match = /^holder ready ([1-9]\d*)$/u.exec(line);
  assert.ok(match, `expected the holder to announce itself, got ${JSON.stringify(line)}`);
  return Number(match[1]);
}

for (const [label, frame] of [
  ["ACP", { jsonrpc: "2.0", id: 1, method: "initialize", params: { text: "雪\n" } }],
  ["stream-json", { type: "user", message: { role: "user", content: [{ type: "text", text: "雪\n" }] } }],
]) {
  test(`writes opaque ${label} frames in order, even above the pipe buffer`, { timeout: 8000 }, async () => {
    const child = run(`process.stdin.pipe(process.stdout);`);
    const frames = [frame, { ...frame, bulk: "🦊".repeat(128 * 1024) }, frame];
    const output = (async () => {
      const received = [];
      for await (const line of createInterface({ input: child.stdout })) received.push(JSON.parse(line));
      return received;
    })();
    try {
      await Promise.all(frames.map((frame) => child.write(frame)));
      assert.deepEqual(await child.stop(), { code: 0, signal: null });
      assert.deepEqual(await output, frames);
      await assert.rejects(child.write(frame), /stdin is closed/);
    } finally {
      await child.stop({ graceful: false });
    }
  });
}

test("returns the final bounded stderr bytes after stdio drains", { timeout: 8000 }, async () => {
  const child = run(`process.stderr.write("x".repeat(65536) + "last-line");`, { stderrTailBytes: 9 });
  assert.deepEqual(await child.closed, { code: 0, signal: null });
  assert.equal(child.stderrTail(), "last-line");
});

test("reports executable launch failure as a closed process", { timeout: 8000 }, async () => {
  const child = startAgentProcess("no-such-pi-agent-runtime-test-executable", [], options);
  const exit = await child.closed;
  assert.equal(exit.error?.code, "ENOENT");
  await assert.rejects(child.write({ test: true }));
});

test("does not start an already-aborted invocation", () => {
  const controller = new AbortController();
  const reason = new Error("before spawn");
  controller.abort(reason);
  assert.throws(() => run("process.exit(1)", { signal: controller.signal }), (error) => error === reason);
});

test("falls back to forced shutdown for a process that ignores EOF and SIGTERM", { timeout: 8000, skip: process.platform === "win32" }, async () => {
  const child = run(`process.on("SIGTERM", () => {}); process.stdin.resume(); setInterval(() => {}, 1000); console.log("ready");`);
  const output = createInterface({ input: child.stdout });
  try {
    const ready = await output[Symbol.asyncIterator]().next();
    assert.equal(ready.value, "ready");
    assert.deepEqual(await child.stop({ graceMs: 50 }), { code: null, signal: "SIGKILL" });
  } finally {
    output.close();
    await child.stop({ graceful: false });
  }
});

test("an immediate stop can escalate a graceful stop already waiting on EOF", { timeout: 8000, skip: process.platform === "win32" }, async () => {
  const child = run(`process.stdin.resume(); setInterval(() => {}, 1000); console.log("ready");`);
  const output = createInterface({ input: child.stdout });
  try {
    assert.equal((await output[Symbol.asyncIterator]().next()).value, "ready");
    const graceful = child.stop({ graceMs: 60_000 });
    const immediate = child.stop({ graceful: false });
    assert.deepEqual(await immediate, { code: null, signal: "SIGKILL" });
    assert.deepEqual(await graceful, await child.closed);
  } finally {
    output.close();
    await child.stop({ graceful: false });
  }
});

test("closing one worker does not poison a replacement's stdout", { timeout: 8000 }, async () => {
  const first = run(`process.stdin.resume(); setInterval(() => {}, 1000);`);
  await first.stop({ graceful: false });
  const next = run(`process.stdin.pipe(process.stdout);`);
  const output = createInterface({ input: next.stdout });
  try {
    const answer = output[Symbol.asyncIterator]().next();
    await next.write({ still: "works" });
    assert.deepEqual(JSON.parse((await answer).value), { still: "works" });
  } finally {
    output.close();
    await next.stop();
  }
});

test("termination reaches a descendant in the same POSIX process group", { timeout: 8000, skip: process.platform === "win32" }, async () => {
  const child = run(`
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    process.stdin.resume();
    setInterval(() => {}, 1000);
    spawn(process.execPath, ["-e", ${JSON.stringify(`
      process.on("SIGTERM", () => process.stdout.write("descendant terminated\\n", () => process.exit(0)));
      setInterval(() => {}, 1000);
      console.log("descendant ready");
    `)}], { stdio: ["ignore", "inherit", "inherit"] });
  `);
  const lines = createInterface({ input: child.stdout });
  try {
    assert.deepEqual(await once(lines, "line", { signal: AbortSignal.timeout(3000) }), ["descendant ready"]);
    const terminated = once(lines, "line", { signal: AbortSignal.timeout(3000) });
    const closing = child.stop({ graceMs: 300 });
    assert.deepEqual(await terminated, ["descendant terminated"]);
    assert.deepEqual(await closing, { code: null, signal: "SIGKILL" });
  } finally {
    lines.close();
    await child.stop({ graceful: false });
  }
});

test("an abort releases a blocked writer even when the child never reads stdin", { timeout: 8000 }, async () => {
  const child = run(`setInterval(() => {}, 1000); console.log("not reading");`);
  const lines = createInterface({ input: child.stdout });
  try {
    assert.deepEqual(await once(lines, "line", { signal: AbortSignal.timeout(3000) }), ["not reading"]);
    const controller = new AbortController();
    const pending = child.write({ payload: "x".repeat(2 * 1024 * 1024) }, { signal: controller.signal });
    const reason = new Error("stop waiting for frame");
    const aborted = assert.rejects(pending, (error) => error === reason);
    controller.abort(reason);
    await aborted;
  } finally {
    lines.close();
    await child.stop({ graceful: false });
  }
});

test("forwards UTF-8 stderr even with capture disabled", { timeout: 8000 }, async () => {
  const chunks = [];
  const child = run(`
    const bytes = Buffer.from("diagnostic 🐙\\n");
    process.stderr.write(bytes.subarray(0, -3));
    process.stdin.once("data", () => {
      process.stderr.write(bytes.subarray(-3));
      process.stdin.destroy();
    });
    console.log("ready");
  `, { stderrTailBytes: 0, onStderr: (chunk) => chunks.push(chunk) });
  const lines = createInterface({ input: child.stdout });
  try {
    assert.deepEqual(await once(lines, "line", { signal: AbortSignal.timeout(3000) }), ["ready"]);
    await child.write({ proceed: true });
    assert.deepEqual(await child.stop(), { code: 0, signal: null });
    assert.equal(chunks.join(""), "diagnostic 🐙\n");
    assert.equal(child.stderrTail(), "");
  } finally {
    lines.close();
    await child.stop({ graceful: false });
  }
});

// Exiting is not closing: a descendant keeps the inherited pipes open, so
// `closed` outlives the leader. A forced call must bound the wait that the
// graceful caller is already committed to, in either POSIX grace phase.
for (const [variant, graceMs, watchdogMs, holderLifetimeMs] of [
  ["EOF", 30_000, 1500, 4000],
  ["TERM", 3000, 1000, 10_000],
]) {
  test(`forced stop bounds an existing grace wait with inherited pipes (${variant})`, { timeout: 20_000, skip: process.platform === "win32" }, async () => {
    const survivesEof = variant === "TERM";
    const child = run(leaderSource(holderSource(holderLifetimeMs, { survivesTerm: survivesEof }), { survivesEof }));
    const lines = createInterface({ input: child.stdout });
    let closedExit;
    child.closed.then((exit) => { closedExit = exit; }, () => {});
    let watchdog;
    try {
      await readHolder(lines);
      const graceful = settled(child.stop({ graceMs }));
      if (survivesEof) {
        // The leader ignores EOF, so the first grace interval ends in a group
        // TERM it obeys while the holder survives and keeps the pipes open.
        await pollUntil(() => child.exitCode === 0, 6000);
      } else {
        await pollUntil(() => child.exitCode === 0, 3000);
      }
      assert.equal(closedExit, undefined, "the holder must keep the pipes open after the leader exits");
      const forced = settled(child.stop({ graceful: false, killWaitMs: 50 }));
      const joined = settled(child.stop({ graceful: false, killWaitMs: 5000 }));
      const results = await Promise.race([
        Promise.all([graceful, forced, joined]),
        new Promise((resolve) => { watchdog = setTimeout(() => resolve("watchdog"), watchdogMs); }),
      ]);
      assert.notEqual(results, "watchdog", "both callers must settle instead of waiting out the old grace period");
      for (const result of results) {
        assert.equal(result.status, "rejected");
        assert.match(result.reason.message, shutdownDeadline);
      }
      assert.equal(results[1].reason, results[0].reason, "the escalation must share the graceful caller's result");
      assert.equal(results[2].reason, results[0].reason, "a longer timeout must not start a second kill budget");
    } finally {
      clearTimeout(watchdog);
      lines.close();
      await child.stop({ graceful: false, killWaitMs: 500 }).catch(() => {});
    }
  });
}

test("forced stop bounds an existing grace wait with inherited pipes (control)", { timeout: 20_000, skip: process.platform === "win32" }, async () => {
  // Same fixture without the holder's TERM listener: the group TERM closes the
  // pipes, so graceful shutdown alone still resolves.
  const child = run(leaderSource(holderSource(10_000), { survivesEof: true }));
  const lines = createInterface({ input: child.stdout });
  try {
    await readHolder(lines);
    assert.deepEqual(await child.stop({ graceMs: 3000 }), { code: 0, signal: null });
  } finally {
    lines.close();
    await child.stop({ graceful: false, killWaitMs: 500 }).catch(() => {});
  }
});

test("a stop after the forced deadline reports the eventual close without signaling a dead leader", { timeout: 20_000, skip: process.platform === "win32" }, async () => {
  const child = run(leaderSource(holderSource(2000)));
  const lines = createInterface({ input: child.stdout });
  let holderPid;
  try {
    holderPid = await readHolder(lines);
    const graceful = settled(child.stop({ graceMs: 30_000 }));
    await pollUntil(() => child.exitCode === 0, 3000);
    const forced = await settled(child.stop({ graceful: false, killWaitMs: 50 }));
    assert.equal(forced.status, "rejected");
    assert.match(forced.reason.message, shutdownDeadline);
    const bounded = await Promise.race([graceful, delay(2000).then(() => "pending")]);
    assert.equal(bounded.status, "rejected", "the graceful caller shares the forced deadline");
    assert.equal(bounded.reason, forced.reason);
    assert.equal(processExists(holderPid), true, "a dead leader's group must not be signaled");
    const closed = await child.closed;
    assert.deepEqual(closed, { code: 0, signal: null });
    assert.deepEqual(await child.stop({ graceful: false }), closed, "a later stop reports the actual exit");
    assert.deepEqual(await child.stop(), closed);
  } finally {
    lines.close();
    await child.stop({ graceful: false, killWaitMs: 500 }).catch(() => {});
  }
});

test("attachAgentStdio rejects unsupported stderr before installing listeners", () => {
  const cases = [
    ["an encoded text stream", () => {
      const stderr = new PassThrough();
      stderr.setEncoding("utf8");
      return stderr;
    }, {}],
    ["an object-mode stream", () => new PassThrough({ objectMode: true }), { stderrTailBytes: 0 }],
  ];
  for (const [label, createStderr, stdioOptions] of cases) {
    const stdin = new PassThrough();
    const stderr = createStderr();
    try {
      const before = {
        stdinError: stdin.listenerCount("error"),
        stderrData: stderr.listenerCount("data"),
        stderrEnd: stderr.listenerCount("end"),
      };
      assert.throws(
        () => attachAgentStdio({ stdin, stderr }, stdioOptions),
        (error) => {
          assert.equal(error instanceof TypeError, true, `${label}: expected TypeError, got ${error?.constructor?.name}`);
          assert.match(error.message, /stderr/);
          assert.match(error.message, /byte mode/);
          return true;
        },
        `${label} must be rejected during attach`,
      );
      assert.equal(stdin.listenerCount("error"), before.stdinError, `${label}: stdin listener leaked`);
      assert.equal(stderr.listenerCount("data"), before.stderrData, `${label}: stderr data listener leaked`);
      assert.equal(stderr.listenerCount("end"), before.stderrEnd, `${label}: stderr end listener leaked`);
    } finally {
      stdin.destroy();
      stderr.destroy();
    }
  }
});

test("attachAgentStdio decodes split raw UTF-8 bytes and keeps the bounded tail", async () => {
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const observed = [];
  try {
    const stdio = attachAgentStdio({ stdin, stderr }, {
      stderrTailBytes: 5,
      onStderr: (chunk) => observed.push(chunk),
    });
    const full = Buffer.from("diagnostic 🐙\n");
    const ended = once(stderr, "end");
    stderr.write(full.subarray(0, 13));
    stderr.write(full.subarray(13));
    stderr.end();
    await ended;
    assert.equal(observed.join(""), "diagnostic 🐙\n");
    assert.equal(stdio.stderrTail(), "🐙\n");
  } finally {
    stdin.destroy();
    stderr.destroy();
  }
});

test("attachAgentStdio returns an empty tail without stdio streams", () => {
  assert.equal(attachAgentStdio({ stdin: null, stderr: null }).stderrTail(), "");
});
