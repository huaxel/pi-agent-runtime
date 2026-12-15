import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { killProcessTree, signalProcessTree } from "../dist/index.js";

const posix = process.platform !== "win32";
const alive = "setInterval(() => {}, 1000)";

function spawnWorker(source, stdio = ["ignore", "ignore", "ignore"]) {
  // Detached so the child leads its own group, which is what a group kill
  // addresses. Both adapters that own their launch do the same.
  return spawn(process.execPath, ["-e", source], { stdio, detached: true, windowsHide: true });
}

/**
 * Start a worker that reports `ready` only after its own setup ran.
 *
 * A `SIGTERM` handler installed by the script is not in place when `spawn`
 * returns, so killing on the spawn event tests Node's default disposition
 * instead of the handler. Every case below waits for the marker.
 */
async function startWorker(body) {
  const child = spawnWorker(`${body}\nprocess.stdout.write("ready");`, ["ignore", "pipe", "ignore"]);
  let output = "";
  for await (const chunk of child.stdout) {
    output += chunk.toString("utf8");
    if (output.includes("ready")) break;
  }
  return { child, pid: child.pid, output: output.replace("ready", "") };
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

test("kills the worker and the descendant that shares its group", { skip: !posix }, async () => {
  const grandchild = `spawn(process.execPath, ["-e", ${JSON.stringify(alive)}], { stdio: "ignore" })`;
  const { child: parent, pid: parentPid, output } = await startWorker(
    `const { spawn } = require("node:child_process");\n` +
      `const grandchild = ${grandchild};\n` +
      `process.stdout.write(String(grandchild.pid));`,
  );
  const grandchildPid = Number(output.trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `no grandchild pid in ${JSON.stringify(output)}`);

  try {
    // Only the parent is signallable by pid; reaching the grandchild proves the
    // group was addressed rather than the leader alone.
    killProcessTree(parent, { killWaitMs: 500 });
    await once(parent, "close");
    assert.equal(processExists(parentPid), false);
    assert.equal(processExists(grandchildPid), false, "the descendant outlived the group kill");
  } finally {
    killProcessTree(parent, { killWaitMs: 500 });
    try {
      process.kill(grandchildPid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

test("sends SIGKILL at once when no grace is given", { skip: !posix }, async () => {
  const { child } = await startWorker(`process.on("SIGTERM", () => {});\n${alive};`);
  try {
    killProcessTree(child);
    const [, signal] = await once(child, "close");
    assert.equal(signal, "SIGKILL");
  } finally {
    killProcessTree(child);
  }
});

test("lets a cooperative worker use the grace period", { skip: !posix }, async () => {
  const { child } = await startWorker(`process.on("SIGTERM", () => process.exit(0));\n${alive};`);
  try {
    killProcessTree(child, { graceMs: 2_000, killWaitMs: 500 });
    const [code, signal] = await once(child, "close");
    assert.equal(code, 0, "the SIGTERM handler owns the exit");
    assert.equal(signal, null);
  } finally {
    killProcessTree(child);
  }
});

test("escalates to SIGKILL when the worker ignores SIGTERM", { skip: !posix }, async () => {
  const { child } = await startWorker(`process.on("SIGTERM", () => {});\n${alive};`);
  try {
    const started = Date.now();
    killProcessTree(child, { graceMs: 150, killWaitMs: 500 });
    const [, signal] = await once(child, "close");
    assert.equal(signal, "SIGKILL");
    assert.ok(Date.now() - started >= 100, "the escalation fired before the grace period elapsed");
  } finally {
    killProcessTree(child);
  }
});

test("signals nothing after the worker has exited", { skip: !posix }, async () => {
  const { child } = await startWorker(`${alive};`);
  child.kill("SIGKILL");
  await once(child, "close");
  // A recycled pid must never be signalled on behalf of a dead worker.
  assert.doesNotThrow(() => killProcessTree(child));
  assert.doesNotThrow(() => signalProcessTree(child, "SIGTERM"));
});

test("rejects a negative budget instead of scheduling a kill", { skip: !posix }, async () => {
  const { child, pid } = await startWorker(`${alive};`);
  try {
    assert.throws(() => killProcessTree(child, { graceMs: -1 }), RangeError);
    assert.throws(() => killProcessTree(child, { killWaitMs: 1.5 }), RangeError);
    assert.equal(processExists(pid), true, "a rejected call must not signal");
  } finally {
    killProcessTree(child, { killWaitMs: 500 });
  }
});
