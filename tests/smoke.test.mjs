import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const smokePath = fileURLToPath(new URL("../scripts/smoke.mjs", import.meta.url));
// A command no machine has, so the bootstrap below always intercepts the
// spawn and a real installed CLI is never reached.
const fixtureCommand = "/nonexistent/smoke-regression-fixture";
const successLine = /vibe: initialize passed; shutdown completed/u;

// The fixture answers one initialize frame and then leaves with `exit`. A
// safety timer bounds it if the smoke run never writes the frame.
const fixture = (exit) => `
process.stdout.on("error", () => {});
setTimeout(() => process.exit(3), 5000);
process.stdin.once("data", () => {
  const frame = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
  process.stdout.write(frame + "\\n", () => { ${exit}; });
});
`;

// A worker that answers initialize, then waits for end-of-input and only after
// that begins a slow but clean shutdown. The delay is longer than the runtime's
// default 750 ms grace, which is the point: an installed CLI that needs more
// time than that must still be reported as a clean exit by the smoke check.
const slowExitMs = 1100;
const slowFixture = `
process.stdout.on("error", () => {});
setTimeout(() => process.exit(3), 5000);
process.stdin.once("data", () => {
  const frame = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
  process.stdout.write(frame + "\\n");
});
process.stdin.once("end", () => {
  setTimeout(() => process.exit(0), ${slowExitMs});
});
`;

// The smoke entrypoint reads process.argv at module scope and calls the
// runtime, which imports `spawn` from node:child_process. Patch that export
// for the fixture command only, resync the ESM bindings, then import the real
// entrypoint so nothing in the runtime or the script is altered.
const bootstrap = (fixtureSource) => `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
const target = process.env.VIBE_ACP_BIN;
const realSpawn = childProcess.spawn;
childProcess.spawn = (command, args, options) =>
  command === target
    ? realSpawn(process.execPath, ${JSON.stringify(["-e", fixtureSource])}, options)
    : realSpawn(command, args, options);
syncBuiltinESMExports();
process.argv = [process.execPath, ${JSON.stringify(smokePath)}, "vibe"];
await import(pathToFileURL(${JSON.stringify(smokePath)}).href);
`;

function runSmoke(source) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", bootstrap(source)], {
    cwd: process.cwd(),
    env: { ...process.env, VIBE_ACP_BIN: fixtureCommand },
    encoding: "utf8",
    timeout: 20000,
  });
}

const output = (result) => `${result.stdout}\n${result.stderr}`;

test("smoke reports success when the worker exits cleanly after initialize", { timeout: 25000 }, () => {
  const result = runSmoke(fixture("process.exit(0)"));
  assert.equal(result.error, undefined, `bootstrap did not finish: ${result.error?.message}\n${output(result)}`);
  assert.equal(result.status, 0, `expected a successful smoke run\n${output(result)}`);
  assert.match(result.stdout, /vibe: initialize passed; shutdown completed cleanly \(code 0\)/u);
});

test("smoke fails when the worker exits nonzero after initialize", { timeout: 25000 }, () => {
  const result = runSmoke(fixture("process.exit(7)"));
  assert.equal(result.error, undefined, `bootstrap did not finish: ${result.error?.message}\n${output(result)}`);
  assert.notEqual(result.status, 0, `expected a failing smoke run after an abnormal exit\n${output(result)}`);
  assert.doesNotMatch(result.stdout, successLine);
  assert.match(result.stderr, /code 7/u);
});

test("smoke fails when the worker is terminated by a signal", {
  timeout: 25000,
  skip: process.platform === "win32" ? "POSIX signals are unavailable on Windows" : false,
}, () => {
  const result = runSmoke(fixture('process.kill(process.pid, "SIGTERM")'));
  assert.equal(result.error, undefined, `bootstrap did not finish: ${result.error?.message}\n${output(result)}`);
  assert.notEqual(result.status, 0, `expected a failing smoke run after a signalled exit\n${output(result)}`);
  assert.doesNotMatch(result.stdout, successLine);
  assert.match(result.stderr, /signal SIGTERM/u);
});

test("smoke allows a slow clean exit after end-of-input", { timeout: 25000 }, () => {
  const result = runSmoke(slowFixture);
  assert.equal(result.error, undefined, `bootstrap did not finish: ${result.error?.message}\n${output(result)}`);
  assert.equal(result.status, 0, `expected a successful smoke run after a slow clean exit\n${output(result)}`);
  assert.match(result.stdout, /vibe: initialize passed; shutdown completed cleanly \(code 0\)/u);
});
