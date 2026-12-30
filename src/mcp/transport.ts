/**
 * Minimal MCP server over Streamable HTTP — the slice bridge adapters need.
 *
 * Implements JSON-RPC 2.0 dispatch, the initialize handshake, `tools/list`,
 * `tools/call`, `ping`, session ids, and JSON or SSE response framing without
 * pulling in the full MCP SDK dependency tree.
 *
 * Deliberately out of scope: server-initiated notifications or sampling,
 * resource and prompt capabilities, SSE stream resumption (`Last-Event-ID`),
 * and OAuth. Batch requests (removed from the spec in 2025-06-18) are still
 * answered per element with bounded entry count and aggregate reply bytes.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

/** Protocol revisions this server can answer. */
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"] as const;
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1]!;

export const SESSION_HEADER = "mcp-session-id";

/**
 * Batches were removed from the spec in 2025-06-18 and are answered per element
 * only for older clients. The input cap bounds the bytes of a request, not the
 * work inside it: every entry may be a `tools/call`, and all replies are
 * accumulated before any is sent. A single request therefore must not be able
 * to ask for unbounded work.
 */
const MAX_BATCH_ENTRIES = 32;

/**
 * Aggregate budget for one batch's replies.
 *
 * Each item's reply is measured as it is produced, and the batch stops asking
 * for more once the budget is spent — the remaining messages get an error
 * naming the budget instead of running the work.
 */
const MAX_BATCH_RESPONSE_BYTES = 2 * 1024 * 1024;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export interface JsonRpcId {
  id: string | number | null;
}

export interface JsonRpcRequest extends JsonRpcId {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CallToolRequest extends JsonRpcId {
  params: { name: string; arguments?: Record<string, unknown> };
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpImageContent {
  type: "image";
  /** Base64-encoded image bytes, without a data-URL prefix. */
  data: string;
  mimeType: string;
  uri?: string;
}

export type McpContentBlock = McpTextContent | McpImageContent;

export interface CallToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export type ToolListHandler = () => { tools: ToolDefinition[] } | Promise<{ tools: ToolDefinition[] }>;
export type ToolCallHandler = (
  request: CallToolRequest,
  signal: AbortSignal,
) => CallToolResult | Promise<CallToolResult>;

interface JsonRpcError {
  code: number;
  message: string;
}

function errorResponse(id: JsonRpcId["id"], error: JsonRpcError): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error };
}

function resultResponse(id: JsonRpcId["id"], result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function isRequest(value: unknown): value is JsonRpcRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.jsonrpc === "2.0" && typeof record.method === "string";
}

/** A message with an `id` expects a response; one without is a notification. */
function hasId(message: JsonRpcRequest): boolean {
  return message.id !== undefined && message.id !== null;
}

/** JSON-RPC ids are strings or numbers; anything else cannot be echoed safely. */
function isValidRequestId(id: unknown): boolean {
  return id === undefined || id === null || typeof id === "string" || typeof id === "number";
}

/**
 * Methods that only make sense as requests. MCP has no notification form of
 * `tools/call`: an id-less call cannot be correlated with its result, so an
 * id-less call is rejected instead of silently executed with the reply dropped.
 */
const REQUEST_ONLY_METHODS = new Set(["initialize", "ping", "tools/list", "tools/call"]);

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(undefined);
      }
    });
    req.on("error", () => resolve(undefined));
  });
}

export interface McpServerInfo {
  name: string;
  version: string;
}

/** Holds the tool handlers and answers dispatched requests. One instance per session. */
export class McpServer {
  private readonly info: McpServerInfo;
  private toolListHandler?: ToolListHandler;
  private toolCallHandler?: ToolCallHandler;
  private closed = false;

  constructor(
    info: McpServerInfo,
    _options?: { capabilities?: { tools?: Record<string, unknown> } },
  ) {
    this.info = info;
  }

  setToolListHandler(handler: ToolListHandler): void {
    this.toolListHandler = handler;
  }

  setToolCallHandler(handler: ToolCallHandler): void {
    this.toolCallHandler = handler;
  }

  /** Binds this server to its transport; the transport performs the I/O. */
  async connect(transport: StreamableHTTPServerTransport): Promise<void> {
    if (this.closed) throw new Error("server is closed");
    transport.attach(this);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Dispatch one JSON-RPC request. Notifications answer `undefined`. */
  async handle(message: JsonRpcRequest, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
    // A closed session must not run tools: a batch already being dispatched
    // when DELETE arrived may still hold remaining messages.
    if (this.closed) throw new Error("server is closed");
    const id = hasId(message) ? message.id ?? null : undefined;
    if (REQUEST_ONLY_METHODS.has(message.method) && id === undefined) {
      return errorResponse(null, {
        code: INVALID_REQUEST,
        message: `${message.method} requires a string or numeric id`,
      });
    }
    const reply = (result: unknown): Record<string, unknown> | undefined =>
      id === undefined ? undefined : resultResponse(id, result);
    const fail = (code: number, text: string): Record<string, unknown> | undefined =>
      id === undefined ? undefined : errorResponse(id, { code, message: text });

    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
        const protocolVersion =
          typeof requested === "string" &&
          (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : LATEST_PROTOCOL_VERSION;
        return reply({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: this.info.name, version: this.info.version },
        });
      }
      case "ping":
        return reply({});
      case "tools/list": {
        if (!this.toolListHandler) return reply({ tools: [] });
        const listed = await this.toolListHandler();
        return reply({ tools: listed.tools });
      }
      case "tools/call": {
        const params = message.params;
        const name = params?.name;
        if (typeof name !== "string" || !name) return fail(INVALID_PARAMS, "tools/call requires a tool name");
        if (!this.toolCallHandler) return fail(METHOD_NOT_FOUND, `unknown tool: ${name}`);
        const args = params?.arguments;
        const result = await this.toolCallHandler(
          {
            id: message.id,
            params: {
              name,
              arguments:
                typeof args === "object" && args !== null && !Array.isArray(args)
                  ? (args as Record<string, unknown>)
                  : {},
            },
          },
          signal,
        );
        return reply(result);
      }
      default:
        // Notifications (initialized, cancelled, …) need no answer; anything
        // else naming an unknown method is an error the client should see.
        return fail(METHOD_NOT_FOUND, `method not found: ${message.method}`);
    }
  }
}

export interface StreamableHTTPServerTransportOptions {
  sessionIdGenerator?: () => string;
  onsessioninitialized?: (sessionId: string) => void;
  onsessionclosed?: (sessionId?: string) => void;
}

/**
 * Streamable-HTTP framing for one session.
 *
 * Request handling intentionally assumes the caller has already authenticated
 * the request, validated the Host header, capped the body, and resolved which
 * session it belongs to.
 */
export class StreamableHTTPServerTransport {
  sessionId?: string;
  onclose?: () => void;
  private readonly sessionIdGenerator?: () => string;
  private readonly onsessioninitialized?: (sessionId: string) => void;
  private readonly onsessionclosed?: (sessionId?: string) => void;
  private server?: McpServer;
  private readonly pendingRequests = new Set<AbortController>();
  private closed = false;

  constructor(options?: StreamableHTTPServerTransportOptions) {
    this.sessionIdGenerator = options?.sessionIdGenerator;
    this.onsessioninitialized = options?.onsessioninitialized;
    this.onsessionclosed = options?.onsessionclosed;
  }

  /** Bind the server whose handlers answer this transport's requests. */
  attach(server: McpServer): void {
    this.server = server;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pendingRequests) request.abort();
    // Callbacks run while `sessionId` is still set so the bridge can remove
    // the session from its map by that id.
    const id = this.sessionId;
    this.onsessionclosed?.(id);
    this.onclose?.();
    this.sessionId = undefined;
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void> {
    if (this.closed) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      await this.close();
      return;
    }
    if (req.method !== "POST") {
      // No server-initiated messages, so no standing GET stream to offer.
      res.writeHead(405, { Allow: "POST, DELETE" }).end();
      return;
    }

    const body = parsedBody !== undefined ? parsedBody : await readBody(req);
    if (body === undefined) {
      this.respond(req, res, [errorResponse(null, { code: PARSE_ERROR, message: "invalid JSON body" })]);
      return;
    }
    const raw = Array.isArray(body) ? body : [body];
    if (raw.length > MAX_BATCH_ENTRIES) {
      this.respond(req, res, [
        errorResponse(null, {
          code: INVALID_REQUEST,
          message: `batch exceeds ${MAX_BATCH_ENTRIES} entries`,
        }),
      ]);
      return;
    }
    const messages = raw.filter(isRequest);
    if (messages.length === 0) {
      this.respond(req, res, [errorResponse(null, { code: INVALID_REQUEST, message: "not a JSON-RPC request" })]);
      return;
    }

    const initializing = messages.some((message) => message.method === "initialize");
    if (initializing && this.sessionId === undefined) {
      const generated = this.sessionIdGenerator?.();
      if (generated) this.sessionId = generated;
    }

    const responses: Record<string, unknown>[] = [];
    let responseBytes = 0;
    let overBudget = false;
    if (this.closed || res.destroyed) return;
    const request = new AbortController();
    const disconnect = () => request.abort();
    this.pendingRequests.add(request);
    res.once("close", disconnect);
    try {
      for (const message of messages) {
        if (request.signal.aborted) break;
        if (!this.server) {
          if (hasId(message)) {
            responses.push(errorResponse(message.id ?? null, { code: INTERNAL_ERROR, message: "server not attached" }));
          }
          continue;
        }
        if (!isValidRequestId(message.id)) {
          responses.push(
            errorResponse(null, {
              code: INVALID_REQUEST,
              message: "request id must be a string or a number",
            }),
          );
          continue;
        }
        if (overBudget) {
          if (hasId(message)) {
            responses.push(
              errorResponse(message.id ?? null, {
                code: INVALID_REQUEST,
                message: `batch response exceeds ${MAX_BATCH_RESPONSE_BYTES} bytes`,
              }),
            );
          }
          continue;
        }
        try {
          const response = await this.server.handle(message, request.signal);
          if (response) {
            responses.push(response);
            responseBytes += JSON.stringify(response).length;
            if (responseBytes >= MAX_BATCH_RESPONSE_BYTES) overBudget = true;
          }
        } catch (error) {
          if (hasId(message)) {
            responses.push(
              errorResponse(message.id ?? null, {
                code: INTERNAL_ERROR,
                message: error instanceof Error ? error.message : "internal error",
              }),
            );
          }
        }
      }
    } finally {
      res.off("close", disconnect);
      this.pendingRequests.delete(request);
    }
    if (res.destroyed) return;

    if (responses.length === 0) {
      res.writeHead(202, this.sessionHeaders()).end();
      if (initializing) this.onsessioninitialized?.(this.sessionId ?? "");
      return;
    }
    this.respond(req, res, responses);
    if (initializing) this.onsessioninitialized?.(this.sessionId ?? "");
  }

  private sessionHeaders(): Record<string, string> {
    return this.sessionId ? { [SESSION_HEADER]: this.sessionId } : {};
  }

  /**
   * Answer with JSON when the client accepts it, otherwise a one-message SSE
   * stream. Clients commonly send `Accept: application/json, text/event-stream`,
   * while a strict SSE-only client must not receive JSON.
   */
  private respond(req: IncomingMessage, res: ServerResponse, responses: Record<string, unknown>[]): void {
    if (res.headersSent) return;
    const accept = String(req.headers.accept ?? "");
    const acceptsJson = accept.includes("application/json") || accept === "" || accept === "*/*";
    const headers = this.sessionHeaders();
    if (acceptsJson) {
      res.writeHead(200, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(responses.length === 1 ? responses[0] : responses));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...headers,
    });
    for (const response of responses) {
      res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
    }
    res.end();
  }
}
