/**
 * Loopback MCP bridge: the security wrapper, session lifecycle, and long-call
 * parking shared by Pi adapters that expose host tools to an ACP/CLI agent.
 *
 * The caller owns vendor configuration (descriptor placement, staged homes,
 * read-only built-ins) and tool policy; this module owns the HTTP hardening
 * (loopback bind, exact Host check, per-bridge token, bounded body, structural
 * input budget), the MCP session table with optional idle reclamation, and the
 * park/escalate/poll loop for calls that outlive the agent's request timeout.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { isBridgeInputWithinBudget } from "./input-budget.js";
import { POLL_TOOL_NAME, READ_RESULT_TOOL_NAME, type BridgeToolDef } from "./tools.js";
import {
  McpServer,
  StreamableHTTPServerTransport,
  type McpContentBlock,
  type McpImageContent,
  type ToolDefinition,
} from "./transport.js";

export const BRIDGE_SERVER_NAME = "pi";
export const BRIDGE_TOKEN_HEADER = "x-pi-bridge-token";
export const BRIDGE_MCP_PATH = "/mcp";
export const DEFAULT_ESCALATE_AFTER_MS = 45_000;
export const DEFAULT_POLL_WAIT_MS = 45_000;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_MAX_RESULT_CHARS = 64_000;
export const DEFAULT_SESSION_CAP = 16;

const EVICTION_MIN_IDLE_MS = 1_000;
const PAGE_NOTE_RESERVE_BYTES = 360;
const MAX_RETAINED_RESULTS = 16;
/**
 * Escalated records kept when nothing collects them.
 *
 * A record outlives the session that produced it (an agent may recycle its
 * Streamable HTTP session mid-turn), so no session close removes it; this cap is
 * what keeps an agent that never polls from growing the map for the bridge's
 * life.
 */
const MAX_RETAINED_ESCALATIONS = 16;

export interface BridgePark {
  callId: string;
  /** Real host tool name, not the sanitized MCP name. */
  toolName: string;
  args: Record<string, unknown>;
}

export interface BridgeToolResult {
  text: string;
  /** Validated inline images accompanying the established text render. */
  images?: readonly McpImageContent[];
  isError: boolean;
  /**
   * The end of `text` that is mid-tool messages rather than the tool's own
   * result. When a result is paged, this leads page 1 so it is never lost.
   */
  messages?: string;
}

export type BridgeParkHandler = (park: BridgePark) => boolean;

export interface BridgeToolContext {
  signal: AbortSignal;
  /** The currently advertised bridged tools (excludes bridge built-ins). */
  tools(): readonly BridgeToolDef[];
}

export interface BridgeExtraTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, context: BridgeToolContext) => BridgeToolResult | Promise<BridgeToolResult>;
}

/** Structurally identical to an ACP `mcpServers` entry. */
export interface BridgeMcpServerDescriptor {
  name: string;
  type: "http";
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface McpBridgeResultPaging {
  /** Largest text delivered inline in one tool result, in UTF-8 bytes. */
  maxInlineBytes: number;
  /** How many paged results to retain; oldest is dropped first. Default 16. */
  maxRetained?: number;
}

export interface StartMcpBridgeOptions {
  tools?: readonly BridgeToolDef[];
  /** Adapter-owned tools answered synchronously (read-only built-ins, lean lookup). */
  extraTools?: readonly BridgeExtraTool[];
  /** Advertised MCP server name. Default `"pi"`. */
  serverName?: string;
  serverVersion?: string;
  /** `serverInfo.name` reported by initialize. Default `<serverName>-bridge`. */
  implementationName?: string;
  /** Header carrying the per-bridge token. Default `x-pi-bridge-token`. */
  tokenHeader?: string;
  path?: string;
  /** Port to bind on 127.0.0.1. Default 0 (ephemeral). */
  port?: number;
  maxBodyBytes?: number;
  /** Truncate text longer than this before delivery. 0 disables truncation. */
  maxResultChars?: number;
  /** Override the advertised description for a bridged tool (built-ins are unaffected). */
  toolDescription?: (tool: BridgeToolDef) => string;
  /** Filter the final advertised tool catalog (for example to hide built-ins when broken). */
  filterAdvertisedTools?: (tools: ToolDefinition[]) => ToolDefinition[];
  /** Retain oversized results and serve later pages via `bridge_read_result`. */
  resultPaging?: McpBridgeResultPaging;
  escalateAfterMs?: number;
  pollWaitMs?: number;
  escalationMessage?: (info: { callId: string; toolName: string; pollTool: string }) => string;
  onResultTruncated?: (info: { tool: string; chars: number; limit: number }) => void;
  onDebug?: (event: string, data?: Record<string, unknown>) => void;
  sessionCap?: number;
  /** Close sessions idle this long; omit to disable idle reclamation. */
  sessionIdleMs?: number;
  idleSweep?: "auto" | "manual";
  /** When one session exists and a request omits the session header, use it. */
  singleSessionFallback?: boolean;
  /** Reject structurally oversized JSON before session resolution. Default true. */
  inputBudget?: boolean;
}

export interface McpBridgeDescription {
  url: string;
  toolCount: number;
  toolsListed: number;
  pendingResults: number;
  waitingPolls: number;
  sessions: number;
  listening: boolean;
}

export interface McpBridgeHandle {
  descriptor: BridgeMcpServerDescriptor;
  /** Advertised MCP names this bridge serves, including its built-ins. */
  readonly toolNames: readonly string[];
  setTools(tools: readonly BridgeToolDef[]): void;
  setExtraTools(tools: readonly BridgeExtraTool[]): void;
  setParkHandler(handler: BridgeParkHandler | undefined): void;
  completePark(callId: string, result: BridgeToolResult): boolean;
  hasUnfetchedResult(callId: string): boolean;
  failAllParks(message: string): void;
  discardParks(callIds: Iterable<string>): void;
  reapIdleSessions(): Promise<void>;
  describe(): McpBridgeDescription;
  close(): Promise<void>;
}

/**
 * The bridge tool a client tool title names, if any.
 *
 * Clients title MCP calls by server and tool, using either `mcp_<server>.<tool>`
 * or `<server>_<tool>`; only exact names this bridge serves match, so a native
 * tool can never pass as one.
 */
export function bridgeToolFromTitle(
  title: string | undefined,
  toolNames: readonly string[],
  serverName = BRIDGE_SERVER_NAME,
): string | undefined {
  const value = title?.trim();
  if (!value) return undefined;
  for (const prefix of [`mcp_${serverName}.`, `${serverName}_`]) {
    if (!value.startsWith(prefix)) continue;
    const name = value.slice(prefix.length);
    if (toolNames.includes(name)) return name;
  }
  return undefined;
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function truncateMiddle(
  text: string,
  max: number,
  onTruncated?: (info: { chars: number; limit: number }) => void,
): string {
  if (max <= 0 || text.length <= max) return text;
  onTruncated?.({ chars: text.length, limit: max });
  const markerFor = (omitted: number) => `\n\n(bridge result truncated: ${omitted} chars omitted)\n\n`;
  let marker = markerFor(text.length - max);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const available = max - marker.length;
    if (available <= 0) return text.slice(0, max);
    const headLength = Math.ceil(available / 2);
    const tailLength = available - headLength;
    const next = markerFor(text.length - headLength - tailLength);
    if (next.length === marker.length) {
      return text.slice(0, headLength) + next + (tailLength > 0 ? text.slice(-tailLength) : "");
    }
    marker = next;
  }
  return text.slice(0, max);
}

function buildResultPages(text: string, handle: string, maxInlineBytes: number): string[] {
  const buffer = Buffer.from(text, "utf8");
  const chunkBudget = Math.max(1, maxInlineBytes - PAGE_NOTE_RESERVE_BYTES);
  const spans: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < buffer.length; ) {
    let end = Math.min(start + chunkBudget, buffer.length);
    if (end < buffer.length) {
      while (end > start && (buffer[end]! & 0xc0) === 0x80) end -= 1;
      if (end === start) end = Math.min(start + chunkBudget, buffer.length);
    }
    spans.push({ start, end });
    start = end;
  }
  const totalPages = spans.length;
  return spans.map(({ start, end }, index) => {
    const page = index + 1;
    const chunk = buffer.subarray(start, end).toString("utf8");
    const range = `bytes ${start + 1}-${end} of ${buffer.length}`;
    return page === totalPages
      ? `${chunk}\n\n[Pi tool result ${range}, page ${page}/${totalPages} (end of result). This continues the same tool result.]`
      : `${chunk}\n\n[Pi tool result ${range}, page ${page}/${totalPages}. Call ${READ_RESULT_TOOL_NAME} with {"handle":"${handle}","page":${page + 1}} to read the next page; it continues the same tool result.]`;
  });
}

interface BridgeSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  last: number;
  active: number;
  parks: number;
  closing: boolean;
}

type EscalationRecord = { name: string; result?: BridgeToolResult; wakePoll?: () => void };

export async function startMcpBridge(options: StartMcpBridgeOptions = {}): Promise<McpBridgeHandle> {
  const token = randomBytes(32).toString("hex");
  const serverName = options.serverName ?? BRIDGE_SERVER_NAME;
  const serverVersion = options.serverVersion ?? "1";
  const implementationName = options.implementationName ?? `${serverName}-bridge`;
  const tokenHeader = options.tokenHeader ?? BRIDGE_TOKEN_HEADER;
  const path = options.path ?? BRIDGE_MCP_PATH;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const paging = options.resultPaging;
  if (
    paging &&
    (!Number.isFinite(paging.maxInlineBytes) || paging.maxInlineBytes <= PAGE_NOTE_RESERVE_BYTES)
  ) {
    throw new TypeError(`resultPaging.maxInlineBytes must be greater than ${PAGE_NOTE_RESERVE_BYTES}`);
  }
  const maxRetained = paging?.maxRetained ?? MAX_RETAINED_RESULTS;
  const escalateAfterMs = options.escalateAfterMs ?? DEFAULT_ESCALATE_AFTER_MS;
  const pollWaitMs = options.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
  const sessionCap = options.sessionCap ?? DEFAULT_SESSION_CAP;
  const sessionIdleMs = options.sessionIdleMs;
  const singleSessionFallback = options.singleSessionFallback ?? true;
  const enforceInputBudget = options.inputBudget ?? true;
  const debug = options.onDebug ?? (() => undefined);
  const pollTool =
    `the "${POLL_TOOL_NAME}" tool of the "${serverName}" MCP server ` +
    `(mcp_${serverName}.${POLL_TOOL_NAME} or ${serverName}_${POLL_TOOL_NAME})`;

  let tools: readonly BridgeToolDef[] = [...(options.tools ?? [])];
  let extraTools: readonly BridgeExtraTool[] = [...(options.extraTools ?? [])];
  let parkHandler: BridgeParkHandler | undefined;
  let toolsListed = 0;
  let stopping = false;
  let sweep: NodeJS.Timeout | undefined;

  const parks = new Map<string, (result: BridgeToolResult) => void>();
  const parkOwners = new Map<string, BridgeSession>();
  const escalations = new Map<string, EscalationRecord>();
  /** Why a callId left `escalations` under the cap, so a late poll is told the truth. */
  const droppedEscalations = new Map<string, string>();
  const retainedResults = new Map<string, { pages: string[]; isError: boolean }>();
  const sessions = new Map<string, BridgeSession>();
  const pendingSessions = new Set<BridgeSession>();

  const toolText = (text: string, isError = false): { content: McpContentBlock[]; isError?: boolean } => ({
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  });

  const deliverResult = (result: BridgeToolResult, toolName: string): { content: McpContentBlock[]; isError?: boolean } => {
    const bounded = truncateMiddle(result.text, maxResultChars, (info) =>
      options.onResultTruncated?.({ tool: toolName, ...info }),
    );
    const images = result.images ?? [];
    if (paging && Buffer.byteLength(bounded, "utf8") > paging.maxInlineBytes) {
      const handle = randomBytes(6).toString("hex");
      const pagedText =
        result.messages && bounded.endsWith(result.messages)
          ? `${result.messages.trimStart()}\n\n[result of the tool call]:\n${bounded.slice(0, -result.messages.length)}`
          : bounded;
      const pages = buildResultPages(pagedText, handle, paging.maxInlineBytes);
      retainedResults.set(handle, { pages, isError: result.isError });
      while (retainedResults.size > maxRetained) {
        const oldest = retainedResults.keys().next().value;
        if (oldest === undefined) break;
        retainedResults.delete(oldest);
      }
      return {
        content: [{ type: "text", text: pages[0]! }, ...images],
        ...(result.isError ? { isError: true } : {}),
      };
    }
    return {
      content: [{ type: "text", text: bounded }, ...images],
      ...(result.isError ? { isError: true } : {}),
    };
  };

  const advertisedTools = (): ToolDefinition[] => {
    const listed: ToolDefinition[] = [
      ...extraTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
      ...tools.map((tool) => ({
        name: tool.name,
        description: options.toolDescription?.(tool) ?? tool.description,
        inputSchema: tool.inputSchema,
      })),
      {
        name: POLL_TOOL_NAME,
        description: "Wait briefly for the result of a bridged Pi tool call that returned STILL RUNNING.",
        inputSchema: {
          type: "object",
          properties: {
            callId: { type: "string", description: "Call ID returned in the STILL RUNNING message." },
          },
          required: ["callId"],
        },
      },
      ...(paging
        ? [
            {
              name: READ_RESULT_TOOL_NAME,
              description:
                "Read a later page of a long Pi tool result that arrived paged. It answers from the result already received and runs nothing again.",
              inputSchema: {
                type: "object",
                properties: {
                  handle: { type: "string", description: "Handle from the page note." },
                  page: { type: "integer", description: "Page number to read (page 1 is delivered with the result)." },
                },
                required: ["handle", "page"],
              },
            },
          ]
        : []),
    ];
    return options.filterAdvertisedTools ? options.filterAdvertisedTools(listed) : listed;
  };

  const currentToolNames = (): string[] => advertisedTools().map((tool) => tool.name);

  const createSession = async (initialActive: number): Promise<BridgeSession | undefined> => {
    let session!: BridgeSession;
    const server = new McpServer(
      { name: implementationName, version: serverVersion },
      { capabilities: { tools: {} } },
    );
    server.setToolListHandler(() => {
      toolsListed += 1;
      return { tools: advertisedTools() };
    });
    server.setToolCallHandler(async (request, signal) => {
      try {
        const name = request.params.name;
        const args = (request.params.arguments ?? {}) as Record<string, unknown>;
        const context: BridgeToolContext = { signal, tools: () => tools };

        const extra = extraTools.find((tool) => tool.name === name);
        if (extra) return deliverResult(await extra.handler(args, context), name);

        if (name === POLL_TOOL_NAME) {
          const callId = stringArg(args.callId);
          if (!callId) return toolText("Error: 'callId' argument is required.", true);
          const record = escalations.get(callId);
          const dropped = !record ? droppedEscalations.get(callId) : undefined;
          debug("bridge.poll", {
            callId,
            known: Boolean(record),
            ready: Boolean(record?.result),
            ...(dropped ? { dropped: true } : {}),
          });
          if (!record) {
            if (dropped) {
              droppedEscalations.delete(callId);
              return toolText(`Error: ${dropped}`, true);
            }
            return toolText(
              `Error: no escalated bridge call "${callId}". It either finished synchronously or the callId is invalid.`,
              true,
            );
          }
          if (record.wakePoll) return toolText(`A poll for callId ${callId} is already waiting.`, true);
          if (!record.result) {
            await new Promise<void>((resolve) => {
              const wake = () => {
                clearTimeout(timer);
                signal.removeEventListener("abort", wake);
                resolve();
              };
              const timer = setTimeout(wake, pollWaitMs);
              record.wakePoll = wake;
              signal.addEventListener("abort", wake, { once: true });
              if (signal.aborted) wake();
            });
            record.wakePoll = undefined;
          }
          // An abandoned poll must not consume a result a retry could fetch.
          if (signal.aborted) return toolText("MCP poll closed.", true);
          if (!record.result) {
            return toolText(
              `STILL RUNNING: Pi tool "${record.name}" (callId ${callId}) has not finished yet. Poll again.`,
              false,
            );
          }
          escalations.delete(callId);
          droppedEscalations.delete(callId);
          debug("bridge.poll.result", { callId, isError: record.result.isError });
          return deliverResult(record.result, record.name);
        }

        if (paging && name === READ_RESULT_TOOL_NAME) {
          const handle = stringArg(args.handle);
          if (!handle) return toolText("Error: 'handle' argument is required.", true);
          const record = retainedResults.get(handle);
          if (!record) {
            return toolText(
              `Error: no retained Pi tool result for handle "${handle}". It may have expired or the bridge restarted; re-run the Pi tool if needed.`,
              true,
            );
          }
          const page = typeof args.page === "number" ? args.page : Number(args.page);
          if (!Number.isInteger(page) || page < 1 || page > record.pages.length) {
            return toolText(
              `Error: page ${String(args.page)} is out of range; this result has pages 1-${record.pages.length}.`,
              true,
            );
          }
          return toolText(record.pages[page - 1]!, page === 1 ? record.isError : false);
        }

        const bridged = tools.find((tool) => tool.name === name);
        if (!bridged) return toolText(`Bridge tool failed: Unknown tool: ${name}`, true);
        const callArgs =
          args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
        const callId = randomUUID();
        const handler = parkHandler;
        debug("bridge.call", { callId, tool: bridged.piName, accepting: Boolean(handler) });
        if (!handler) return toolText("Pi tool bridge is not awaiting calls right now; retry shortly.", true);

        let escalateTimer: NodeJS.Timeout | undefined;
        let didEscalate = false;
        let settled = false;
        const parked = await new Promise<BridgeToolResult | undefined>((resolve) => {
          const onAbort = () => {
            if (settled || didEscalate) return;
            settled = true;
            if (escalateTimer) clearTimeout(escalateTimer);
            parks.delete(callId);
            releaseOwner(callId, session);
            resolve({ text: "MCP tool call closed.", isError: true });
          };
          parks.set(callId, (res) => {
            settled = true;
            if (escalateTimer) clearTimeout(escalateTimer);
            signal.removeEventListener("abort", onAbort);
            if (didEscalate) {
              const record = escalations.get(callId);
              if (record) {
                record.result = res;
                record.wakePoll?.();
              }
            } else {
              resolve(res);
            }
          });
          session.parks += 1;
          parkOwners.set(callId, session);
          let accepted = false;
          try {
            accepted = handler({ callId, toolName: bridged.piName, args: callArgs });
          } catch {
            accepted = false;
          }
          if (!accepted) {
            parks.delete(callId);
            releaseOwner(callId, session);
            resolve(undefined);
            return;
          }
          if (settled) return;
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          escalateTimer = setTimeout(() => {
            didEscalate = true;
            signal.removeEventListener("abort", onAbort);
            debug("bridge.escalate", { callId, tool: bridged.piName });
            retainEscalation(callId, bridged.piName);
            resolve({
              text: options.escalationMessage
                ? options.escalationMessage({ callId, toolName: bridged.piName, pollTool })
                : [
                    `STILL RUNNING: the Pi tool "${bridged.piName}" is still running in Pi.`,
                    `Call ${pollTool} with callId "${callId}" to wait for and fetch its result. Keep polling until it finishes; do not end the turn or start unrelated work while Pi is running this tool.`,
                  ].join("\n"),
              isError: false,
            });
          }, escalateAfterMs);
          (escalateTimer as unknown as { unref?: () => void }).unref?.();
        });
        if (!parked) return toolText("Pi turn is not awaiting tool calls; the call was not executed.", true);
        return deliverResult(parked, bridged.piName);
      } catch (error) {
        return toolText(
          `Bridge tool failed: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        if (!id) return;
        pendingSessions.delete(session);
        if (!stopping && !session.closing) sessions.set(id, session);
      },
      onsessionclosed: () => {
        const id = transport.sessionId;
        void closeSession(id, session);
      },
    });
    session = {
      transport,
      server,
      last: Date.now(),
      active: initialActive,
      parks: 0,
      closing: false,
    };
    // Reserve the slot before awaiting connect so concurrent initializes see it.
    pendingSessions.add(session);
    try {
      await server.connect(transport);
    } catch {
      session.closing = true;
      pendingSessions.delete(session);
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      return undefined;
    }
    return session;
  };

  const releaseOwner = (callId: string, session: BridgeSession): void => {
    if (parkOwners.get(callId) !== session) return;
    parkOwners.delete(callId);
    session.parks = Math.max(0, session.parks - 1);
  };

  /**
   * Record that a call escalated, evicting the oldest record when the cap is
   * reached so a client that never collects cannot grow the map without bound.
   */
  const retainEscalation = (callId: string, name: string): void => {
    while (escalations.size >= MAX_RETAINED_ESCALATIONS) {
      const oldest = escalations.keys().next();
      if (oldest.done) break;
      const evicted = escalations.get(oldest.value);
      escalations.delete(oldest.value);
      if (!evicted) break;
      const hadResult = Boolean(evicted.result);
      const wokePoll = Boolean(evicted.wakePoll);
      const reason = hadResult
        ? `Bridge dropped the result for callId "${oldest.value}": more than ${MAX_RETAINED_ESCALATIONS} escalated calls went uncollected.`
        : `Bridge stopped tracking callId "${oldest.value}": more than ${MAX_RETAINED_ESCALATIONS} escalated calls went uncollected.`;
      debug("bridge.escalation.evict", { callId: oldest.value, hadResult, wokePoll });
      // A poll may already be waiting on this record: answer it now rather than
      // letting it discover the gap on its next attempt.
      evicted.result ??= { text: reason, isError: true };
      evicted.wakePoll?.();
      // The record is gone, so its park can never deliver anything, and a park
      // nobody releases keeps its session unreapable — closeSession no longer
      // clears escalated parks, so nothing else would. Records, parks, and their
      // owners stay bounded together.
      const owner = parkOwners.get(oldest.value);
      if (owner) releaseOwner(oldest.value, owner);
      parks.delete(oldest.value);
      droppedEscalations.set(oldest.value, reason);
    }
    while (droppedEscalations.size > MAX_RETAINED_ESCALATIONS) {
      const stale = droppedEscalations.keys().next();
      if (stale.done) break;
      droppedEscalations.delete(stale.value);
    }
    escalations.set(callId, { name });
  };

  const closeSession = async (id: string | undefined, session: BridgeSession): Promise<void> => {
    if (session.closing) return;
    session.closing = true;
    if (id) sessions.delete(id);
    pendingSessions.delete(session);
    let escalatedKept = 0;
    let failedParks = 0;
    for (const [callId, owner] of [...parkOwners]) {
      if (owner !== session) continue;
      releaseOwner(callId, session);
      // An escalated call was already answered with STILL RUNNING, so the
      // callId the agent holds — not this session — owns the result now. Closing
      // the session must not drop it: an agent that recycled its MCP session
      // mid-turn still polls for it, and a bridge that forgot the record would
      // answer every poll with "no escalated bridge call" while the call is
      // still running.
      if (escalations.has(callId)) {
        escalatedKept += 1;
        continue;
      }
      failedParks += 1;
      const resolve = parks.get(callId);
      parks.delete(callId);
      resolve?.({ text: "MCP session closed.", isError: true });
    }
    debug("bridge.session.close", { escalatedKept, failedParks });
    await session.transport.close().catch(() => undefined);
    await session.server.close().catch(() => undefined);
  };

  const reapIdleSessions = async (): Promise<void> => {
    if (sessionIdleMs === undefined) return;
    const now = Date.now();
    const idle: Array<[string, BridgeSession]> = [];
    for (const [id, session] of sessions) {
      if (session.active === 0 && session.parks === 0 && now - session.last >= sessionIdleMs) idle.push([id, session]);
    }
    await Promise.all(idle.map(([id, session]) => closeSession(id, session)));
  };

  const evictLeastRecentlyUsedIdle = (): boolean => {
    const cutoff = Date.now() - EVICTION_MIN_IDLE_MS;
    let victim: [string, BridgeSession] | undefined;
    for (const entry of sessions) {
      const session = entry[1];
      if (session.active !== 0 || session.parks !== 0 || session.last > cutoff) continue;
      if (!victim || session.last < victim[1].last) victim = entry;
    }
    if (!victim) return false;
    void closeSession(victim[0], victim[1]);
    return true;
  };

  const failAllParks = (message: string): void => {
    const pending = [...parks.entries()];
    for (const [callId, resolve] of pending) {
      const owner = parkOwners.get(callId);
      if (owner) releaseOwner(callId, owner);
      parks.delete(callId);
      const record = escalations.get(callId);
      if (record) {
        record.result = { text: message, isError: true };
        record.wakePoll?.();
      }
      try {
        resolve({ text: message, isError: true });
      } catch {
        // Ignore settle races.
      }
    }
  };

  const completePark = (callId: string, result: BridgeToolResult): boolean => {
    const owner = parkOwners.get(callId);
    if (owner) {
      releaseOwner(callId, owner);
      owner.last = Date.now();
    }
    const resolve = parks.get(callId);
    if (!resolve) return false;
    parks.delete(callId);
    try {
      resolve(result);
    } catch {
      // Ignore settle races.
    }
    return true;
  };

  const discardParks = (callIds: Iterable<string>): void => {
    for (const callId of callIds) {
      const resolve = parks.get(callId);
      parks.delete(callId);
      const owner = parkOwners.get(callId);
      if (owner) releaseOwner(callId, owner);
      resolve?.({ text: "Pi provider operation completed.", isError: true });
      escalations.delete(callId);
    }
  };

  const bound = { port: 0 };
  const readBody = (req: IncomingMessage): Promise<{ body?: unknown; tooLarge: boolean; invalid: boolean }> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (value: { body?: unknown; tooLarge: boolean; invalid: boolean }) => {
        if (done) return;
        done = true;
        resolve(value);
      };
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBodyBytes) {
          req.removeAllListeners("data");
          req.resume();
          finish({ tooLarge: true, invalid: false });
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        if (!text) return finish({ body: undefined, invalid: false, tooLarge: false });
        try {
          finish({ body: JSON.parse(text), tooLarge: false, invalid: false });
        } catch {
          finish({ body: undefined, tooLarge: false, invalid: true });
        }
      });
      req.on("error", () => finish({ body: undefined, tooLarge: false, invalid: true }));
    });

  const resolveSession = async (req: IncomingMessage, body: unknown): Promise<BridgeSession | undefined> => {
    const requested = req.headers["mcp-session-id"];
    if (typeof requested === "string") {
      const session = sessions.get(requested);
      if (!session) return undefined;
      session.last = Date.now();
      session.active += 1;
      return session;
    }
    const isInitialize =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as { method?: unknown }).method === "initialize";
    if (isInitialize) {
      if (stopping) return undefined;
      if (sessions.size + pendingSessions.size >= sessionCap) {
        if (!evictLeastRecentlyUsedIdle() || sessions.size + pendingSessions.size >= sessionCap) return undefined;
      }
      const session = await createSession(1);
      if (!session) return undefined;
      return session;
    }
    if (singleSessionFallback && sessions.size === 1) {
      const session = sessions.values().next().value as BridgeSession | undefined;
      if (session) {
        session.last = Date.now();
        session.active += 1;
      }
      return session;
    }
    return undefined;
  };

  const http: Server = createServer((req, res) => {
    void (async () => {
      try {
        if (stopping) {
          res.writeHead(503).end();
          return;
        }
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname !== path) {
          res.writeHead(404).end();
          return;
        }
        if (req.method !== "POST" && req.method !== "DELETE" && req.method !== "GET") {
          res.writeHead(405, { Allow: "POST, DELETE" }).end();
          return;
        }
        const presented = req.headers[tokenHeader];
        const expected = Buffer.from(token);
        const actual = typeof presented === "string" ? Buffer.from(presented) : undefined;
        if (!actual || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          res.writeHead(403).end();
          return;
        }
        const host = req.headers.host?.trim().toLowerCase();
        if (
          bound.port > 0 &&
          host !== `127.0.0.1:${bound.port}` &&
          host !== `localhost:${bound.port}` &&
          host !== `[::1]:${bound.port}`
        ) {
          res.writeHead(403).end();
          return;
        }

        let body: unknown;
        if (req.method === "POST") {
          const parsed = await readBody(req);
          if (parsed.tooLarge) {
            res.writeHead(413, { Connection: "close" }).end();
            return;
          }
          if (parsed.invalid) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "invalid JSON body" } }));
            return;
          }
          body = parsed.body;
          if (enforceInputBudget && !isBridgeInputWithinBudget(body)) {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Request structure exceeds bridge limits" }));
            return;
          }
        }

        const session = await resolveSession(req, body);
        if (!session) {
          res.writeHead(req.headers["mcp-session-id"] ? 404 : 503).end();
          return;
        }
        try {
          await session.transport.handleRequest(req, res, body);
        } finally {
          session.active = Math.max(0, session.active - 1);
          session.last = Date.now();
          const id = session.transport.sessionId;
          if (id && !session.closing && !stopping) {
            if (!sessions.has(id)) sessions.set(id, session);
            pendingSessions.delete(session);
          } else if (!session.closing) {
            void closeSession(undefined, session);
          } else {
            pendingSessions.delete(session);
          }
        }
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32603, message: error instanceof Error ? error.message : "bridge error" },
            }),
          );
        } else {
          res.end();
        }
      }
    })();
  });
  http.on("error", () => undefined);
  http.on("clientError", (_error, socket) => {
    try {
      socket.destroy();
    } catch {
      // Ignore.
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        http.off("error", onError);
        reject(error);
      };
      http.once("error", onError);
      http.listen(options.port ?? 0, "127.0.0.1", () => {
        http.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    try {
      http.closeAllConnections?.();
      http.close();
    } catch {
      // Best effort.
    }
    throw error;
  }
  const address = http.address();
  if (!address || typeof address === "string") {
    http.close();
    throw new Error("Pi MCP bridge did not bind a TCP port");
  }
  bound.port = address.port;
  const url = `http://127.0.0.1:${bound.port}${path}`;

  if (sessionIdleMs !== undefined && options.idleSweep !== "manual") {
    sweep = setInterval(() => {
      void reapIdleSessions();
    }, Math.max(50, Math.min(sessionIdleMs, 60_000)));
    sweep.unref();
  }

  const close = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    parkHandler = undefined;
    if (sweep) clearInterval(sweep);
    failAllParks("Pi MCP bridge closed.");
    escalations.clear();
    droppedEscalations.clear();
    retainedResults.clear();
    await Promise.all([...sessions].map(([id, session]) => closeSession(id, session)));
    for (const session of pendingSessions) {
      session.closing = true;
      await session.transport.close().catch(() => undefined);
      await session.server.close().catch(() => undefined);
    }
    pendingSessions.clear();
    const closed = new Promise<void>((resolve) => http.close(() => resolve()));
    try {
      http.closeAllConnections?.();
    } catch {
      // Best effort.
    }
    let closeTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        closeTimer = setTimeout(resolve, 2_000);
        closeTimer.unref?.();
      }),
    ]);
    if (closeTimer) clearTimeout(closeTimer);
  };

  return {
    descriptor: {
      name: serverName,
      type: "http",
      url,
      headers: [{ name: tokenHeader, value: token }],
    },
    get toolNames() {
      return currentToolNames();
    },
    setTools(next) {
      tools = [...next];
    },
    setExtraTools(next) {
      extraTools = [...next];
    },
    setParkHandler(next) {
      parkHandler = next;
    },
    completePark,
    hasUnfetchedResult: (callId) => escalations.has(callId),
    failAllParks,
    discardParks,
    reapIdleSessions,
    describe: () => {
      let waitingPolls = 0;
      for (const record of escalations.values()) if (record.wakePoll) waitingPolls += 1;
      return {
        url,
        toolCount: advertisedTools().length,
        toolsListed,
        pendingResults: escalations.size,
        waitingPolls,
        sessions: sessions.size,
        listening: http.listening,
      };
    },
    close,
  };
}
