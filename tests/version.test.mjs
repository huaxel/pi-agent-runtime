import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readEnvVar } from "../dist/index.js";
import {
  AcpAbortError,
  detectAgentVersion,
  parseAgentVersion,
  resolveCommand,
} from "../dist/acp/index.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-version-agent.mjs", import.meta.url));

test("parseAgentVersion extracts semver-looking versions and resolveCommand treats blanks as unset", () => {
  assert.equal(parseAgentVersion("vibe 3.2.5"), "3.2.5");
  assert.equal(parseAgentVersion("v1.2.3-beta.1 (build 4)"), "1.2.3-beta.1");
  assert.equal(parseAgentVersion("no version here"), undefined);
  assert.equal(parseAgentVersion(undefined), undefined);

  assert.equal(resolveCommand("  /bin/agent  ", "fallback"), "/bin/agent");
  assert.equal(resolveCommand("   ", "fallback"), "fallback");
  assert.equal(resolveCommand(undefined, "fallback"), "fallback");
});

test("detectAgentVersion probes --version, parses output, and returns undefined on failure", async () => {
  const version = await detectAgentVersion({
    command: process.execPath,
    args: [fixture, "ok"],
    env: { ...process.env, FAKE_VERSION_OUTPUT: "fake-agent v3.2.5" },
  });
  assert.equal(version, "3.2.5");

  const badExit = await detectAgentVersion({
    command: process.execPath,
    args: ["-e", "process.exit(1)", "fail"],
  });
  assert.equal(badExit, undefined);

  const missing = await detectAgentVersion({
    command: "/definitely/not/a/binary",
    args: ["missing"],
  });
  assert.equal(missing, undefined);
});

test("detectAgentVersion aborts with AcpAbortError and times out as undefined", async () => {
  const controller = new AbortController();
  const aborted = detectAgentVersion(
    {
      command: process.execPath,
      args: [fixture, "abort"],
      env: { ...process.env, FAKE_VERSION_DELAY_MS: "2000" },
    },
    controller.signal,
  );
  controller.abort();
  await assert.rejects(aborted, (error) => error instanceof AcpAbortError);

  const timedOut = await detectAgentVersion({
    command: process.execPath,
    args: [fixture, "timeout"],
    env: { ...process.env, FAKE_VERSION_DELAY_MS: "200" },
    timeoutMs: 10,
  });
  assert.equal(timedOut, undefined);
});

test("readEnvVar uses exact lookup off Windows and case-insensitive lookup on Windows", () => {
  assert.equal(readEnvVar({ PATH: "/bin" }, "PATH", "linux"), "/bin");
  assert.equal(readEnvVar({ Path: "C:\\bin" }, "PATH", "linux"), undefined);
  assert.equal(readEnvVar({ Path: "C:\\bin" }, "PATH", "win32"), "C:\\bin");
  assert.equal(readEnvVar({ PATH: "C:\\bin", Path: "C:\\other" }, "PATH", "win32"), "C:\\bin");
});
