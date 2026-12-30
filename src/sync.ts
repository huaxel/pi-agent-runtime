/**
 * Transcript sync record and warm-session reuse decision.
 *
 * Pure and Pi-agnostic: messages are structural, system messages are excluded
 * from conversation anchors (because host prompts and tool catalogs change
 * independently of the exchange), and fingerprints use `digest()` over
 * canonical JSON.
 */

import { digest } from "./digest.js";

/** Structural subset of a host transcript message (zero Pi imports). */
export interface TranscriptMessage {
  role: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

/** Position and content digest of the conversational (non-system) messages consumed. */
export interface TranscriptAnchor {
  count: number;
  fingerprint: string;
}

/** Snapshot of what a warm worker has already been told at the end of a completed turn. */
export interface ConversationSync {
  systemPromptHash: string;
  catalogKey: string;
  syncedInputCount: number;
  syncedInputFingerprint: string;
  syncedAssistantFingerprint: string;
}

export type ReuseRefusal =
  | "no-completed-turn"
  | "instructions-changed"
  | "catalog-changed"
  | "history-rewritten"
  | "no-new-message";

export type ReuseDecision =
  | {
      kind: "delta";
      /** Index into the conversational (non-system) messages where the new delta begins. */
      from: number;
      /** True when `instructionsReplenishable` allowed continuing across a system-prompt change. */
      instructionsChanged?: boolean;
    }
  | { kind: "full"; reason: ReuseRefusal };

export interface DecideReuseCurrent {
  systemPromptHash: string;
  catalogKey: string;
  messages: readonly TranscriptMessage[];
}

export interface DecideReuseOptions {
  /**
   * When true, a changed `systemPromptHash` does not force a full rebuild; the
   * decision returns `delta` with `instructionsChanged: true` so the adapter
   * can deliver an in-band instruction update and keep the upstream prompt cache.
   */
  instructionsReplenishable?: boolean;
}

function projectMessage(message: TranscriptMessage): Record<string, unknown> {
  const projected: Record<string, unknown> = { role: message.role };
  if (message.content !== undefined) projected.content = message.content;
  if (message.toolCallId !== undefined) projected.toolCallId = message.toolCallId;
  if (message.toolName !== undefined) projected.toolName = message.toolName;
  if (message.isError !== undefined) projected.isError = message.isError;
  return projected;
}

function conversationalMessages(messages: readonly TranscriptMessage[]): TranscriptMessage[] {
  return messages.filter((message) => message.role !== "system");
}

/** Compute the count and canonical digest of the conversational (non-system) messages. */
export function anchorOf(messages: readonly TranscriptMessage[]): TranscriptAnchor {
  const conversational = conversationalMessages(messages);
  return {
    count: conversational.length,
    fingerprint: digest(conversational.map(projectMessage)),
  };
}

/**
 * Decide whether a warm worker holding `sync` can continue `current` with a
 * delta prompt or must rebuild with a full prompt.
 *
 * Evaluation order is stable:
 * 1. Completed turn present (`no-completed-turn`)
 * 2. System prompt hash (`instructions-changed`, unless `instructionsReplenishable`)
 * 3. Tool catalog key (`catalog-changed`)
 * 4. Transcript prefix and assistant reply anchor (`history-rewritten`)
 * 5. At least one new conversational message after the reply (`no-new-message`)
 */
export function decideReuse(
  sync: ConversationSync | undefined,
  current: DecideReuseCurrent,
  options?: DecideReuseOptions,
): ReuseDecision {
  if (
    !sync ||
    !Number.isSafeInteger(sync.syncedInputCount) ||
    sync.syncedInputCount < 0 ||
    !sync.syncedInputFingerprint ||
    !sync.syncedAssistantFingerprint
  ) {
    return { kind: "full", reason: "no-completed-turn" };
  }

  const instructionsChanged = sync.systemPromptHash !== current.systemPromptHash;
  if (instructionsChanged && !options?.instructionsReplenishable) {
    return { kind: "full", reason: "instructions-changed" };
  }

  if (sync.catalogKey !== current.catalogKey) {
    return { kind: "full", reason: "catalog-changed" };
  }

  const conversational = conversationalMessages(current.messages);
  if (conversational.length < sync.syncedInputCount) {
    return { kind: "full", reason: "history-rewritten" };
  }

  const prefixFingerprint = anchorOf(conversational.slice(0, sync.syncedInputCount)).fingerprint;
  if (prefixFingerprint !== sync.syncedInputFingerprint) {
    return { kind: "full", reason: "history-rewritten" };
  }

  const assistantAnchor = conversational[sync.syncedInputCount];
  if (
    !assistantAnchor ||
    assistantAnchor.role !== "assistant" ||
    anchorOf([assistantAnchor]).fingerprint !== sync.syncedAssistantFingerprint
  ) {
    return { kind: "full", reason: "history-rewritten" };
  }

  const from = sync.syncedInputCount + 1;
  if (conversational.length <= from) {
    return { kind: "full", reason: "no-new-message" };
  }

  return instructionsChanged
    ? { kind: "delta", from, instructionsChanged: true }
    : { kind: "delta", from };
}
