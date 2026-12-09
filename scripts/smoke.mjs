import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { startAgentProcess } from "../dist/index.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// An installed CLI can need longer than the runtime's 750 ms default to exit
// after end-of-input (a clean 777 ms exit has been measured), and the default
// would SIGTERM it mid-shutdown. This smoke check therefore grants a wider
// allowance of its own; runtime defaults stay as they are for adapters.
const shutdownGraceMs = 3000;

// Only initialize the protocol. Do not authenticate, create a Vibe session,
// send a model prompt, or echo any returned model/account metadata.
const cases = {
  vibe: {
    command: process.env.VIBE_ACP_BIN || "vibe-acp", args: [],
    frame: {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: 1, clientInfo: { name: "pi-agent-runtime-smoke", version }, clientCapabilities: {} },
    },
    matches: (frame) => frame.jsonrpc === "2.0" && frame.id === 1,
    success: (frame) => frame.result?.protocolVersion === 1,
  },
  claude: {
    command: process.env.PI_CLAUDE_CODE_COMMAND || "claude",
    args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "", "--no-session-persistence"],
    frame: { type: "control_request", request_id: "runtime-test", request: { subtype: "initialize" } },
    matches: (frame) => frame.type === "control_response" && frame.response?.request_id === "runtime-test",
    success: (frame) => frame.response?.subtype === "success",
  },
};

for (const name of process.argv.slice(2)) {
  const spec = cases[name];
  assert.ok(spec, `Expected one of: ${Object.keys(cases).join(", ")}`);
  const env = { ...process.env };
  if (name === "claude") {
    // Match the subscription adapter's default: don't inherit API-key auth.
    for (const key of Object.keys(env)) if (key.toUpperCase() === "ANTHROPIC_API_KEY") delete env[key];
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    env.DISABLE_TELEMETRY = "1";
  }
  const child = startAgentProcess(spec.command, spec.args, { cwd: process.cwd(), env });
  const lines = createInterface({ input: child.stdout });
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    void child.stop({ graceful: false }).catch(() => {});
  }, 8000);
  let received = false;
  let exit;
  try {
    await child.write(spec.frame);
    for await (const line of lines) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (!spec.matches(frame)) continue;
      assert.ok(spec.success(frame), `${name} rejected initialization`);
      received = true;
      break;
    }
    assert.ok(received, timedOut ? `${name} did not answer initialize within 8s` : `${name} did not answer initialize`);
  } finally {
    clearTimeout(deadline);
    lines.close();
    exit = await child.stop({ graceMs: shutdownGraceMs });
  }
  // Only claim success once the worker has actually been torn down, and only
  // for a clean exit: a crash after a valid handshake must not pass.
  assert.ok(!exit.error, `${name} failed during shutdown: ${exit.error?.message}`);
  const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
  assert.ok(!exit.signal && exit.code === 0, `${name} did not exit cleanly: ${how}`);
  console.log(`${name}: initialize passed; shutdown completed cleanly (code 0)`);
}
