import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { once } from "node:events";
import test from "node:test";
import { startAgentProcess } from "../dist/index.js";

const options = { cwd: process.cwd(), env: { ...process.env } };
const run = (source, extra = {}) => startAgentProcess(process.execPath, ["-e", source], { ...options, ...extra });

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
