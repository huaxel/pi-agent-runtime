import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { startAgentProcess } from "../dist/index.js";

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

test("forced Windows shutdown terminates the worker and its descendant", {
  skip: process.platform !== "win32", timeout: 15_000,
}, async () => {
  const child = startAgentProcess(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    setInterval(() => {}, 1000);
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); process.stdout.write(String(process.pid) + String.fromCharCode(10));"], {
      stdio: ["ignore", "inherit", "inherit"], windowsHide: true,
    });
  `], { cwd: process.cwd(), env: process.env });
  const output = createInterface({ input: child.stdout });
  let descendant;
  try {
    const [line] = await once(output, "line", { signal: AbortSignal.timeout(5000) });
    descendant = Number(line);
    assert.match(line, /^[1-9]\d*$/u, "expected the descendant to report its PID as plain text");
    assert.ok(processExists(descendant), "descendant must be alive before stop");
    await child.stop({ graceful: false, killWaitMs: 5000 });
    const deadline = AbortSignal.timeout(3000);
    while (processExists(descendant) && !deadline.aborted) await delay(25);
    assert.equal(processExists(descendant), false, "taskkill /T must reach the descendant");
  } finally {
    output.close();
    if (descendant && processExists(descendant)) process.kill(descendant, "SIGKILL");
    await child.stop({ graceful: false });
  }
});
