import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  McpServer,
  SESSION_HEADER,
  StreamableHTTPServerTransport,
} from "../dist/mcp/index.js";

async function startServer(setup) {
  const server = new McpServer({ name: "test-mcp", version: "1.0.0" });
  const events = [];
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => "sess-1",
    onsessioninitialized: (id) => events.push(["init", id]),
    onsessionclosed: (id) => events.push(["closed", id]),
  });
  setup?.(server, transport);
  await server.connect(transport);

  const httpServer = http.createServer((req, res) => {
    void transport.handleRequest(req, res);
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  const url = `http://127.0.0.1:${address.port}/mcp`;
  return {
    url,
    server,
    transport,
    events,
    close: async () => {
      await transport.close();
      await server.close();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

test("initialize, tools/list, tools/call (text and image), ping, and DELETE lifecycle", async () => {
  const ctx = await startServer((server) => {
    server.setToolListHandler(() => ({
      tools: [
        { name: "echo", description: "Echo input", inputSchema: { type: "object", properties: { msg: { type: "string" } } } },
      ],
    }));
    server.setToolCallHandler((req) => ({
      content: [
        { type: "text", text: `got:${req.params.arguments?.msg ?? ""}` },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    }));
  });
  try {
    const initRes = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get(SESSION_HEADER), "sess-1");
    const initBody = await initRes.json();
    assert.equal(initBody.result.protocolVersion, "2025-03-26");
    assert.deepEqual(initBody.result.serverInfo, { name: "test-mcp", version: "1.0.0" });
    assert.deepEqual(ctx.events, [["init", "sess-1"]]);

    const notifRes = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifRes.status, 202);

    const listRes = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const listBody = await listRes.json();
    assert.equal(listBody.result.tools.length, 1);
    assert.equal(listBody.result.tools[0].name, "echo");

    const callRes = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: { msg: "hi" } },
      }),
    });
    const callBody = await callRes.json();
    assert.deepEqual(callBody.result, {
      content: [
        { type: "text", text: "got:hi" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    });

    const getRes = await fetch(ctx.url, { method: "GET" });
    assert.equal(getRes.status, 405);

    const delRes = await fetch(ctx.url, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    assert.deepEqual(ctx.events, [["init", "sess-1"], ["closed", "sess-1"]]);

    const afterClose = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    });
    assert.equal(afterClose.status, 404);
  } finally {
    await ctx.close();
  }
});

test("responds with SSE when client only accepts text/event-stream", async () => {
  const ctx = await startServer();
  try {
    const res = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const text = await res.text();
    assert.match(text, /^event: message\ndata: \{"jsonrpc":"2\.0","id":1,"result":\{\}\}\n\n$/);
  } finally {
    await ctx.close();
  }
});

test("rejects id-less request-only methods and oversized batches", async () => {
  let called = false;
  const ctx = await startServer((server) => {
    server.setToolCallHandler(() => {
      called = true;
      return { content: [{ type: "text", text: "nope" }] };
    });
  });
  try {
    const noId = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "x" } }),
    });
    const noIdBody = await noId.json();
    assert.equal(noIdBody.error.code, -32600);
    assert.equal(called, false);

    const bigBatch = Array.from({ length: 33 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }));
    const batchRes = await fetch(ctx.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bigBatch),
    });
    const batchBody = await batchRes.json();
    assert.equal(batchBody.error.code, -32600);
    assert.match(batchBody.error.message, /exceeds 32/);
  } finally {
    await ctx.close();
  }
});
