#!/usr/bin/env node
// Minimal ACP agent for pi-agent-runtime client tests.
// Speaks newline-delimited JSON-RPC on stdio; behavior is selected by --behavior.
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const behavior = flag("--behavior") ?? "normal";

let nextServerId = 100;
const pendingServer = new Map();
let pendingPromptId;
let pendingPromptSession;
let cancelOnPrompt = false;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const sendResult = (id, result) => send({ jsonrpc: "2.0", id, result });
const sendError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const sendUpdate = (sessionId, update) => send({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId, update },
});
const askServer = (method, params) => new Promise((resolve) => {
  const id = nextServerId++;
  pendingServer.set(id, resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

const sessionResult = {
  sessionId: "fake-session-1",
  models: { availableModels: [{ modelId: "fake-model", name: "Fake" }] },
  modes: {
    currentModeId: "default",
    availableModes: [{ id: "default" }, { id: "plan" }],
  },
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "fake-model",
      options: [{ value: "fake-model", name: "Fake" }],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
    },
  ],
};

async function answerPrompt(id, params) {
  const sessionId = params.sessionId;
  sendUpdate(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "" } });

  if (behavior === "exit") {
    process.stderr.write("fake agent fatal boom\n");
    process.exit(2);
  }
  if (behavior === "garbage") {
    process.stdout.write("this is not json\n");
  }
  if (behavior === "stall") {
    pendingPromptId = id;
    pendingPromptSession = sessionId;
    return;
  }
  if (behavior === "permission") {
    const outcome = await askServer("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tool-1",
        name: "run_command",
        title: "echo hi",
        kind: "execute",
        status: "pending",
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    const selected = outcome?.outcome?.optionId ?? outcome?.outcome?.outcome ?? "none";
    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `outcome:${selected}` },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }
  if (behavior === "deferred-tool") {
    const response = await askServer("fs/read_text_file", { sessionId, path: "/tmp/fake-file.txt" });
    const text = response?.content ?? response?.error?.message ?? "none";
    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `tool:${text}` },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }
  if (behavior === "extension-notify") {
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "_session/retrying",
        params: { sessionId, category: "rate_limit", detail: "retrying" },
      });
    }, 50);
    setTimeout(() => {
      sendResult(id, { stopReason: "end_turn" });
    }, 200);
    return;
  }
  if (behavior === "echo-prompt") {
    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify(params.prompt) },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }
  if (behavior === "cancel") {
    pendingPromptId = id;
    pendingPromptSession = sessionId;
    cancelOnPrompt = true;
    return;
  }

  sendUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "hello " },
  });
  sendUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "from fake" },
  });
  sendUpdate(sessionId, {
    sessionUpdate: "usage_update",
    used: 15,
    size: 1024,
    _meta: { antigravity: { turnUsage: { inputTokens: 10, outputTokens: 5 } } },
  });
  sendResult(id, {
    stopReason: "end_turn",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedReadTokens: 2,
      cachedWriteTokens: 1,
      thoughtTokens: 3,
    },
  });
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;

  if (method === undefined && id !== undefined) {
    const resolve = pendingServer.get(id);
    if (resolve) {
      pendingServer.delete(id);
      resolve(message.result ?? { error: message.error });
    }
    return;
  }
  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: 1,
      agentInfo: { name: "Fake ACP", version: "0.4.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { close: {} },
        seenClientCapabilities: params?.clientCapabilities ?? null,
      },
      authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
    });
    return;
  }
  if (method === "authenticate") {
    sendResult(id, { _meta: { methodId: params?.methodId, receivedMeta: params?._meta ?? null } });
    return;
  }
  if (method === "session/new") {
    sendResult(id, { ...sessionResult, seenMcpServers: params?.mcpServers ?? [] });
    return;
  }
  if (method === "session/load") {
    sendResult(id, { ...sessionResult, seenMcpServers: params?.mcpServers ?? [] });
    return;
  }
  if (method === "session/set_config_option") {
    sendResult(id, { configOptions: sessionResult.configOptions });
    return;
  }
  if (method === "session/set_mode") {
    sendResult(id, {});
    return;
  }
  if (method === "session/close") {
    sendResult(id, {});
    return;
  }
  if (method === "session/prompt") {
    pendingPromptId = id;
    pendingPromptSession = params.sessionId;
    void answerPrompt(id, params);
    return;
  }
  if (method === "session/cancel") {
    if (pendingPromptId !== undefined && pendingPromptSession) {
      sendResult(pendingPromptId, { stopReason: "cancelled" });
      pendingPromptId = undefined;
      pendingPromptSession = undefined;
    }
    return;
  }
  if (id !== undefined) sendError(id, -32601, `${method} not supported`);
});
