import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AcpAbortError,
  AcpClient,
  AcpTimeoutError,
  supportsImagePrompt,
  supportsSessionClose,
} from "../dist/acp/index.js";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

async function withClient(behavior, run, overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-acp-test-"));
  const client = new AcpClient({
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", behavior],
    cwd: dir,
    requestTimeoutMs: 5_000,
    ...overrides,
  });
  try {
    await run(client, dir);
  } finally {
    await client.dispose().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

test("handshake, session lifecycle, streaming updates, and exact usage", async () => {
  const updates = [];
  await withClient("normal", async (client, dir) => {
    const init = await client.initialize({ name: "test-adapter", version: "1.0.0" });
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo?.name, "Fake ACP");
    assert.equal(supportsSessionClose(init), true);
    assert.equal(init.authMethods?.[0]?.id, "oauth-personal");

    const session = await client.newSession(dir);
    assert.equal(session.sessionId, "fake-session-1");
    assert.equal(session.models?.availableModels?.[0]?.modelId, "fake-model");
    assert.equal(session.modes?.currentModeId, "default");
    assert.deepEqual(session.configOptions?.map((option) => option.id), ["model", "thought_level"]);

    const loaded = await client.loadSession(dir, session.sessionId);
    assert.equal(loaded.sessionId, "fake-session-1");

    const config = await client.setConfigOption(session.sessionId, "thought_level", "high");
    assert.equal(config?.length, 2);

    const result = await client.prompt(session.sessionId, "hello");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.usage?.inputTokens, 10);
    assert.equal(result.usage?.outputTokens, 5);
    assert.equal(result.usage?.totalTokens, 15);
    assert.equal(result.usage?.cachedReadTokens, 2);
    assert.equal(result.usage?.cachedWriteTokens, 1);
    assert.equal(result.usage?.thoughtTokens, 3);
  }, {
    onSessionUpdate: (_sessionId, update) => updates.push(update),
  });

  const text = updates
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => update.content?.text ?? "")
    .join("");
  assert.equal(text, "hello from fake");
  assert.ok(updates.some((update) => update.sessionUpdate === "usage_update"));
});

test("ignores unusable stdout lines and still answers", async () => {
  await withClient("garbage", async (client, dir) => {
    await client.initialize({ name: "test-adapter", version: "1.0.0" });
    const session = await client.newSession(dir);
    const result = await client.prompt(session.sessionId, "hi");
    assert.equal(result.stopReason, "end_turn");
  });
});

test("permission requests reach the handler and the answer returns to the agent", async () => {
  let seen;
  const updates = [];
  await withClient(
    "permission",
    async (client, dir) => {
      await client.initialize({ name: "test-adapter", version: "1.0.0" });
      const session = await client.newSession(dir);
      const result = await client.prompt(session.sessionId, "run");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(seen?.toolCall?.name, "run_command");
      assert.equal(seen?.options?.[0]?.optionId, "allow");
      const text = updates.map((update) => update.content?.text ?? "").join("");
      assert.equal(text, "outcome:allow");
    },
    {
      onPermissionRequest: (request) => {
        seen = request;
        return { outcome: "selected", optionId: "allow" };
      },
      onSessionUpdate: (_sessionId, update) => updates.push(update),
    },
  );
});

test("deferred client tools settle later without blocking the read loop", async () => {
  let seenMethod;
  const updates = [];
  await withClient(
    "deferred-tool",
    async (client, dir) => {
      await client.initialize({ name: "test-adapter", version: "1.0.0" });
      const session = await client.newSession(dir);
      const result = await client.prompt(session.sessionId, "read");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(seenMethod, "fs/read_text_file");
      const text = updates.map((update) => update.content?.text ?? "").join("");
      assert.equal(text, "tool:file-body");
    },
    {
      onClientTool: async ({ method, deferred }) => {
        seenMethod = method;
        setTimeout(() => deferred.settle({ content: "file-body" }), 10);
        return "deferred";
      },
      onSessionUpdate: (_sessionId, update) => updates.push(update),
    },
  );
});

test("abort sends session/cancel and a cancelled stopReason resolves normally", async () => {
  await withClient("cancel", async (client, dir) => {
    await client.initialize({ name: "test-adapter", version: "1.0.0" });
    const session = await client.newSession(dir);
    const controller = new AbortController();
    const pending = client.prompt(session.sessionId, "slow", { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    const result = await pending;
    assert.equal(result.stopReason, "cancelled");
  });
});

test("abort without a cancel-capable method rejects with AcpAbortError", async () => {
  await withClient("stall", async (client, dir) => {
    await client.initialize({ name: "test-adapter", version: "1.0.0" });
    const session = await client.newSession(dir);
    const controller = new AbortController();
    const pending = client.request("session/prompt", { sessionId: session.sessionId, prompt: [] }, {
      signal: controller.signal,
      timeoutMs: 0,
    });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (error) => error instanceof AcpAbortError);
  });
});

test("agent exit mid-turn settles the prompt with the stderr tail", async () => {
  await withClient("exit", async (client, dir) => {
    await client.initialize({ name: "test-adapter", version: "1.0.0" });
    const session = await client.newSession(dir);
    await assert.rejects(
      client.prompt(session.sessionId, "die"),
      (error) => /exited before answering/.test(error.message) && /fatal boom/.test(error.message),
    );
  });
});

test("a silent prompt times out with AcpTimeoutError", async () => {
  await withClient(
    "stall",
    async (client, dir) => {
      await client.initialize({ name: "test-adapter", version: "1.0.0" });
      const session = await client.newSession(dir);
      await assert.rejects(
        client.prompt(session.sessionId, "silence", { timeoutMs: 60 }),
        (error) => error instanceof AcpTimeoutError,
      );
    },
    { requestTimeoutMs: 5_000 },
  );
});

test("supportsImagePrompt, client capabilities _meta, authenticate, mcpServers, and content blocks", async () => {
  const updates = [];
  await withClient(
    "echo-prompt",
    async (client, dir) => {
      const init = await client.initialize({ name: "test-adapter", version: "1.0.0" });
      assert.equal(supportsImagePrompt(init), true);
      assert.equal(supportsImagePrompt({ protocolVersion: 1 }), false);
      assert.deepEqual(init.agentCapabilities?.seenClientCapabilities, {
        _meta: { "browser-auth-delegated": true },
      });

      const auth = await client.authenticate("oauth-personal", { flow: "delegated" });
      assert.deepEqual(auth._meta, {
        methodId: "oauth-personal",
        receivedMeta: { flow: "delegated" },
      });

      const mcpServers = [
        {
          name: "pi",
          type: "http",
          url: "http://127.0.0.1:4321/mcp",
          headers: [{ name: "x-pi-bridge-token", value: "tok" }],
        },
      ];
      const created = await client.newSession(dir, { mcpServers });
      assert.deepEqual(created.seenMcpServers, mcpServers);
      const loaded = await client.loadSession(dir, created.sessionId, { mcpServers });
      assert.deepEqual(loaded.seenMcpServers, mcpServers);

      const blocks = [
        { type: "text", text: "describe this" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ];
      const result = await client.prompt(created.sessionId, blocks);
      assert.equal(result.stopReason, "end_turn");
      const echoed = updates.find((u) => u.sessionUpdate === "agent_message_chunk")?.content?.text;
      assert.deepEqual(JSON.parse(echoed), blocks);
    },
    {
      capabilities: { _meta: { "browser-auth-delegated": true } },
      onSessionUpdate: (_sessionId, update) => updates.push(update),
    },
  );
});

test("onNotification receives extension notifications and touchActivity resets prompt timeout", async () => {
  const notifications = [];
  let clientRef;
  await withClient(
    "extension-notify",
    async (client, dir) => {
      clientRef = client;
      await client.initialize({ name: "test-adapter", version: "1.0.0" });
      const session = await client.newSession(dir);
      const result = await client.prompt(session.sessionId, "hi", { timeoutMs: 500 });
      assert.equal(result.stopReason, "end_turn");
      assert.deepEqual(notifications, [
        {
          method: "_session/retrying",
          params: { sessionId: session.sessionId, category: "rate_limit", detail: "retrying" },
        },
      ]);
    },
    {
      onNotification: (method, params) => {
        notifications.push({ method, params });
        if (method === "_session/retrying" && params?.sessionId) {
          clientRef.touchActivity(params.sessionId);
        }
      },
    },
  );
});
