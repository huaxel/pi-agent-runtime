import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  bridgeToolFromTitle,
  BRIDGE_TOKEN_HEADER,
  POLL_TOOL_NAME,
  READ_RESULT_TOOL_NAME,
  startMcpBridge,
} from "../dist/mcp/index.js";

const ECHO_TOOL = {
  name: "echo",
  piName: "echo",
  description: "Echo",
  inputSchema: { type: "object", properties: { value: { type: "string" } } },
};

let nextId = 1;

function tokenOf(bridge) {
  return bridge.descriptor.headers.find((header) => header.name === BRIDGE_TOKEN_HEADER).value;
}

async function rpc(bridge, sessionId, method, params) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    [BRIDGE_TOKEN_HEADER]: tokenOf(bridge),
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(bridge.descriptor.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: response.status, sessionId: response.headers.get("mcp-session-id"), body };
}

async function initialize(bridge) {
  const result = await rpc(bridge, undefined, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(result.status, 200);
  assert.ok(result.sessionId);
  return result.sessionId;
}

function callTool(bridge, sessionId, name, args = {}) {
  return rpc(bridge, sessionId, "tools/call", { name, arguments: args });
}

function rawRequest(url, { method = "POST", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method,
        headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("bridge enforces loopback host, token, path, JSON, and session lifecycle", async () => {
  const bridge = await startMcpBridge({ tools: [ECHO_TOOL] });
  try {
    const url = bridge.descriptor.url;
    const token = tokenOf(bridge);
    // Valid token reaches the session resolver (503: no session for a ping).
    assert.equal(await rawRequest(url, { headers: { [BRIDGE_TOKEN_HEADER]: token }, body: "{}" }), 503);

    // Missing/wrong token
    assert.equal(await rawRequest(url, { body: "{}" }), 403);
    assert.equal(await rawRequest(url, { headers: { [BRIDGE_TOKEN_HEADER]: "wrong" }, body: "{}" }), 403);

    // Non-loopback Host (DNS rebinding defense)
    assert.equal(
      await rawRequest(url, {
        headers: { [BRIDGE_TOKEN_HEADER]: token, Host: "evil.example" },
        body: "{}",
      }),
      403,
    );

    // Wrong path
    const wrongPath = new URL(url);
    wrongPath.pathname = "/other";
    assert.equal(await rawRequest(wrongPath.toString(), { headers: { [BRIDGE_TOKEN_HEADER]: token }, body: "{}" }), 404);

    // Invalid JSON
    assert.equal(await rawRequest(url, { headers: { [BRIDGE_TOKEN_HEADER]: token }, body: "not json" }), 400);

    // Oversized structure
    const wide = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { list: new Array(10_001).fill(0) } });
    assert.equal(await rawRequest(url, { headers: { [BRIDGE_TOKEN_HEADER]: token }, body: wide }), 413);

    const sessionId = await initialize(bridge);
    assert.equal(bridgeToolFromTitle("mcp_pi.echo", bridge.toolNames), "echo");
    assert.equal(bridgeToolFromTitle("pi_echo", bridge.toolNames), "echo");
    assert.equal(bridgeToolFromTitle("native_echo", bridge.toolNames), undefined);
    const listed = await rpc(bridge, sessionId, "tools/list", {});
    assert.deepEqual(
      listed.body.result.tools.map((tool) => tool.name),
      ["echo", POLL_TOOL_NAME],
    );

    // Unknown session is a 404
    assert.equal((await rpc(bridge, "missing", "ping", {})).status, 404);

    // DELETE closes the session
    const deleted = await fetch(url, {
      method: "DELETE",
      headers: { [BRIDGE_TOKEN_HEADER]: token, "mcp-session-id": sessionId },
    });
    assert.equal(deleted.status, 200);
    assert.equal((await rpc(bridge, sessionId, "ping", {})).status, 404);
  } finally {
    await bridge.close();
  }
});

test("parked calls complete synchronously or escalate to poll and deliver once", async () => {
  const bridge = await startMcpBridge({ tools: [ECHO_TOOL], escalateAfterMs: 30, pollWaitMs: 2_000 });
  try {
    const sessionId = await initialize(bridge);
    let parks = [];
    bridge.setParkHandler((park) => {
      parks.push(park);
      return true;
    });

    // Synchronous completion
    const syncCall = callTool(bridge, sessionId, "echo", { value: "one" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(parks.length, 1);
    assert.equal(parks[0].toolName, "echo");
    assert.equal(parks[0].args.value, "one");
    assert.equal(bridge.completePark(parks[0].callId, { text: "sync done", isError: false }), true);
    const syncResult = await syncCall;
    assert.equal(syncResult.body.result.content[0].text, "sync done");

    // Escalation: call returns STILL RUNNING before completion
    parks = [];
    const slowCall = callTool(bridge, sessionId, "echo", { value: "two" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const slowResult = await slowCall;
    const stillRunning = slowResult.body.result.content[0].text;
    assert.match(stillRunning, /STILL RUNNING/);
    const callId = parks[0].callId;
    assert.ok(stillRunning.includes(callId));
    assert.equal(bridge.hasUnfetchedResult(callId), true);

    // A poll while still parked waits, then receives the completed result.
    const pollPromise = callTool(bridge, sessionId, POLL_TOOL_NAME, { callId });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(bridge.completePark(callId, { text: "slow done", isError: false }), true);
    const pollResult = await pollPromise;
    assert.equal(pollResult.body.result.content[0].text, "slow done");
    assert.equal(bridge.hasUnfetchedResult(callId), false);

    // Result is delivered once
    const secondPoll = await callTool(bridge, sessionId, POLL_TOOL_NAME, { callId });
    assert.equal(secondPoll.body.result.isError, true);

    // Unaccepted park is reported as not executed
    bridge.setParkHandler(() => false);
    const rejected = await callTool(bridge, sessionId, "echo", {});
    assert.equal(rejected.body.result.isError, true);
    assert.match(rejected.body.result.content[0].text, /not awaiting tool calls/);
  } finally {
    await bridge.close();
  }
});

test("oversized results are paged and images are preserved", async () => {
  const bridge = await startMcpBridge({
    tools: [ECHO_TOOL],
    resultPaging: { maxInlineBytes: 500, maxRetained: 2 },
  });
  try {
    const sessionId = await initialize(bridge);
    let park;
    bridge.setParkHandler((next) => {
      park = next;
      return true;
    });
    const callPromise = callTool(bridge, sessionId, "echo", {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    const text = "abcdefghij".repeat(300);
    bridge.completePark(park.callId, {
      text,
      isError: false,
      images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    });
    const first = await callPromise;
    assert.equal(first.body.result.content[0].type, "text");
    assert.equal(first.body.result.content[1].type, "image");
    const page1 = first.body.result.content[0].text;
    const handle = /"handle":"([0-9a-f]+)"/.exec(page1)[1];
    assert.match(page1, /page 1\//);

    const listed = await rpc(bridge, sessionId, "tools/list", {});
    assert.ok(listed.body.result.tools.some((tool) => tool.name === READ_RESULT_TOOL_NAME));

    let collected = page1.split("\n\n[Pi tool result")[0];
    let page = 2;
    while (true) {
      const result = await callTool(bridge, sessionId, READ_RESULT_TOOL_NAME, { handle, page });
      const chunk = result.body.result.content[0].text;
      collected += chunk.split("\n\n[Pi tool result")[0];
      if (/\(end of result\)/.test(chunk)) break;
      page += 1;
      assert.ok(page < 100);
    }
    assert.equal(collected, text);

    const outOfRange = await callTool(bridge, sessionId, READ_RESULT_TOOL_NAME, { handle, page: 999 });
    assert.equal(outOfRange.body.result.isError, true);
  } finally {
    await bridge.close();
  }
});

test("synchronous completion inside the park handler releases the session for reaping; escalated parks keep it alive", async () => {
  const bridge = await startMcpBridge({
    tools: [ECHO_TOOL],
    escalateAfterMs: 10,
    pollWaitMs: 500,
    sessionIdleMs: 20,
    idleSweep: "manual",
    sessionCap: 1,
  });
  try {
    const firstSession = await initialize(bridge);
    let completed = false;
    bridge.setParkHandler((park) => {
      completed = bridge.completePark(park.callId, { text: "instant", isError: false });
      return true;
    });
    const instant = await callTool(bridge, firstSession, "echo", {});
    assert.equal(completed, true);
    assert.equal(instant.body.result.content[0].text, "instant");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await bridge.reapIdleSessions();
    assert.equal((await rpc(bridge, firstSession, "ping", {})).status, 404);

    const secondSession = await initialize(bridge);
    let parked;
    bridge.setParkHandler((park) => {
      parked = park;
      return true;
    });
    const slow = await callTool(bridge, secondSession, "echo", {});
    assert.match(slow.body.result.content[0].text, /STILL RUNNING/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await bridge.reapIdleSessions();
    assert.equal((await rpc(bridge, secondSession, "ping", {})).status, 200);
    assert.equal(bridge.completePark(parked.callId, { text: "done", isError: false }), true);
  } finally {
    await bridge.close();
  }
});

test("session cap refuses newcomers until idle sessions are reaped", async () => {
  const bridge = await startMcpBridge({
    tools: [ECHO_TOOL],
    sessionCap: 1,
    sessionIdleMs: 10,
    idleSweep: "manual",
  });
  try {
    const first = await initialize(bridge);
    const refused = await rpc(bridge, undefined, "initialize", {});
    assert.equal(refused.status, 503);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await bridge.reapIdleSessions();
    assert.equal((await rpc(bridge, first, "ping", {})).status, 404);
    const second = await initialize(bridge);
    assert.ok(second);
  } finally {
    await bridge.close();
  }
});

test("an escalated call survives the agent recycling its MCP session", async () => {
  const debugEvents = [];
  const bridge = await startMcpBridge({
    tools: [ECHO_TOOL],
    escalateAfterMs: 20,
    pollWaitMs: 500,
    onDebug: (event, data) => debugEvents.push({ event, data }),
  });
  try {
    let park;
    bridge.setParkHandler((next) => {
      park = next;
      return true;
    });
    const firstSession = await initialize(bridge);
    const slow = await callTool(bridge, firstSession, "echo", { value: "recycle" });
    assert.match(slow.body.result.content[0].text, /STILL RUNNING/);
    const callId = park.callId;

    // A client may recycle its session while the host tool is still running; the
    // callId the agent already holds has to keep working across that.
    const deleted = await fetch(bridge.descriptor.url, {
      method: "DELETE",
      headers: { [BRIDGE_TOKEN_HEADER]: tokenOf(bridge), "mcp-session-id": firstSession },
    });
    assert.equal(deleted.status, 200);
    assert.equal(bridge.describe().pendingResults, 1, "the escalated record outlived the session");
    assert.ok(
      debugEvents.some(
        (entry) =>
          entry.event === "bridge.session.close" &&
          entry.data?.escalatedKept === 1 &&
          entry.data?.failedParks === 0,
      ),
      "debug log records that session close kept the escalated call",
    );

    const secondSession = await initialize(bridge);
    assert.equal(bridge.completePark(callId, { text: "survived", isError: false }), true);
    const poll = await callTool(bridge, secondSession, POLL_TOOL_NAME, { callId });
    assert.equal(poll.body.result.content[0].text, "survived");
    assert.equal(bridge.hasUnfetchedResult(callId), false);
  } finally {
    await bridge.close();
  }
});

test("closing a session still fails calls that never escalated", async () => {
  const bridge = await startMcpBridge({ tools: [ECHO_TOOL], escalateAfterMs: 5_000 });
  try {
    bridge.setParkHandler(() => true);
    const sessionId = await initialize(bridge);
    const parked = callTool(bridge, sessionId, "echo", { value: "never-escalates" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fetch(bridge.descriptor.url, {
      method: "DELETE",
      headers: { [BRIDGE_TOKEN_HEADER]: tokenOf(bridge), "mcp-session-id": sessionId },
    });
    const result = await parked;
    assert.equal(result.body.result.isError, true);
    assert.match(result.body.result.content[0].text, /closed/i);
    assert.equal(bridge.describe().pendingResults, 0);
  } finally {
    await bridge.close();
  }
});

test("uncollected escalated records are capped instead of growing forever", async () => {
  const bridge = await startMcpBridge({ tools: [ECHO_TOOL], escalateAfterMs: 5, pollWaitMs: 50 });
  try {
    const callIds = [];
    bridge.setParkHandler((park) => {
      callIds.push(park.callId);
      return true;
    });
    const sessionId = await initialize(bridge);
    for (let index = 0; index < 17; index += 1) {
      const escalated = await callTool(bridge, sessionId, "echo", { value: String(index) });
      assert.match(escalated.body.result.content[0].text, /STILL RUNNING/);
    }
    assert.equal(bridge.describe().pendingResults, 16);

    // The eldest record is gone, and its poll says why rather than pretending it
    // finished synchronously.
    const evicted = await callTool(bridge, sessionId, POLL_TOOL_NAME, { callId: callIds[0] });
    assert.equal(evicted.body.result.isError, true);
    assert.match(evicted.body.result.content[0].text, /stopped tracking callId/);
    // The park went with the record, even though this session is still alive: a
    // record cannot deliver, so keeping its park only pins the session.
    assert.equal(bridge.completePark(callIds[0], { text: "late", isError: false }), false);
    assert.equal(bridge.completePark(callIds[16], { text: "newest", isError: false }), true);
    const newest = await callTool(bridge, sessionId, POLL_TOOL_NAME, { callId: callIds[16] });
    assert.equal(newest.body.result.content[0].text, "newest");
  } finally {
    await bridge.close();
  }
});

test("a poll already waiting on an evicted record is woken, not left to time out", async () => {
  // The poll's own wait is far longer than the test allows, so only a wake can
  // answer it in time: setting the result alone would let it sit until timeout.
  const debugEvents = [];
  const bridge = await startMcpBridge({
    tools: [ECHO_TOOL],
    escalateAfterMs: 5,
    pollWaitMs: 5_000,
    onDebug: (event, data) => debugEvents.push({ event, data }),
  });
  try {
    const callIds = [];
    bridge.setParkHandler((park) => {
      callIds.push(park.callId);
      return true;
    });
    const sessionId = await initialize(bridge);
    for (let index = 0; index < 16; index += 1) {
      await callTool(bridge, sessionId, "echo", { value: String(index) });
    }
    assert.equal(bridge.describe().pendingResults, 16);

    // The agent is waiting on the eldest record when the cap evicts it.
    const startedAt = Date.now();
    const waiting = callTool(bridge, sessionId, POLL_TOOL_NAME, { callId: callIds[0] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await callTool(bridge, sessionId, "echo", { value: "overflow" });

    const poll = await waiting;
    assert.ok(Date.now() - startedAt < 2_000, "the waiting poll was woken by the eviction");
    assert.equal(poll.body.result.isError, true);
    assert.match(poll.body.result.content[0].text, /stopped tracking callId/);
    assert.equal(bridge.describe().waitingPolls, 0);
    assert.ok(
      debugEvents.some(
        (entry) =>
          entry.event === "bridge.escalation.evict" &&
          entry.data?.callId === callIds[0] &&
          entry.data?.hadResult === false &&
          entry.data?.wokePoll === true,
      ),
      "debug log records the eviction and that it woke a waiting poll",
    );
    // Delivering the error to the woken poll consumes the one-shot dropped notice.
    const retry = await callTool(bridge, sessionId, POLL_TOOL_NAME, { callId: callIds[0] });
    assert.equal(retry.body.result.isError, true);
    assert.match(retry.body.result.content[0].text, /no escalated bridge call/);
  } finally {
    await bridge.close();
  }
});

test("an evicted record releases the park closeSession left behind", async () => {
  const bridge = await startMcpBridge({ tools: [ECHO_TOOL], escalateAfterMs: 5, pollWaitMs: 200 });
  try {
    const callIds = [];
    bridge.setParkHandler((park) => {
      callIds.push(park.callId);
      return true;
    });
    // The first call escalates in a session that then closes, which is the state
    // closeSession leaves behind on purpose.
    const abandonedSession = await initialize(bridge);
    await callTool(bridge, abandonedSession, "echo", { value: "abandoned" });
    await fetch(bridge.descriptor.url, {
      method: "DELETE",
      headers: { [BRIDGE_TOKEN_HEADER]: tokenOf(bridge), "mcp-session-id": abandonedSession },
    });
    assert.equal(bridge.describe().pendingResults, 1);

    // Fill the cap from a second session, then push the abandoned record out.
    const sessionId = await initialize(bridge);
    for (let index = 0; index < 16; index += 1) {
      await callTool(bridge, sessionId, "echo", { value: String(index) });
    }
    assert.equal(bridge.completePark(callIds[0], { text: "late", isError: false }), false);
    assert.equal(bridge.completePark(callIds[16], { text: "live", isError: false }), true);
  } finally {
    await bridge.close();
  }
});
