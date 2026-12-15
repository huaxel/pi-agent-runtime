# Plan 006: One transcript sync record and one reuse decision

Status TODO · Priority P1 · Effort M · Risk MEDIUM · Confidence MEDIUM for the
mechanics, LOW until an adapter adopts it. Written against `d0ae88b` on
2026-12-16, with runtime `0.3.0` uncommitted in the same tree.

## Why

Three adapters independently answer the same question: *can this warm worker
continue the conversation Pi is holding, or must it be rebuilt?* Getting it
wrong costs a spawn, a full history replay, and the entire upstream prompt
cache, so each adapter grew its own record of what the worker has been told.

| Adapter | Record | Decision |
|---|---|---|
| `pi-vibe-acp` | `ConversationSyncState` (`provider-session.ts:141-172`), `fingerprintMessages` (`:1697`) | `canContinueSession` + `describeDivergence` (`:1461-1560`) |
| `pi-agy` | `ConversationSyncState` + `TranscriptAnchor` (`provider-resume.ts:46-56`, `sessions.ts`), `transcriptFingerprint` (`provider-prompt.ts:360`) | `transcriptContinuesConversation` (`provider-resume.ts:19`) |
| `pi-claude-code` | `tipHash` over frames (`claude-cli.ts:1053`, `:1188`) | `canContinue` |

The two records carry the same five fields with different names:

| Meaning | vibe | agy |
|---|---|---|
| messages already sent | `syncedInputCount` | `syncedInputCount` / `anchor.count` |
| fingerprint of them | `syncedInputFingerprint` | `syncedInputFingerprint` / `anchor.fingerprint` |
| fingerprint of the reply | `syncedAssistantFingerprint` | same |
| prelude identity | `systemPrompt` (full text) | `systemPromptHash` |
| tool catalog identity | `bridgeKey` | `bridgeToolsKey` |

Both ladders answer the same reasons in a different order and with different
wording, and both exclude system messages from the conversation fingerprint for
the same reason: Pi's system prompt and tool catalog change mid-session without
the conversation changing. It is the same insight written twice.

The cost is not only duplication. Divergence wording differed enough that the
two adapters' status surfaces could not share a renderer, and the reason enums
drifted: a reason added in one ladder is invisible in the other.

## Proposed API

No Pi import: the message type is structural, so the runtime keeps its promise
not to know what Pi is.

```ts
export interface TranscriptMessage {
  role: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface TranscriptAnchor { count: number; fingerprint: string }
export function anchorOf(messages: readonly TranscriptMessage[]): TranscriptAnchor;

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
  | { kind: "delta"; from: number }
  | { kind: "full"; reason: ReuseRefusal };

export function decideReuse(
  sync: ConversationSync | undefined,
  current: { systemPromptHash: string; catalogKey: string; messages: readonly TranscriptMessage[] },
  options?: { instructionsReplenishable?: boolean },
): ReuseDecision;
```

`instructionsReplenishable` covers what `pi-vibe-acp` now does and the runtime
should not decide for an adapter: a changed system prompt can be delivered as an
instruction update inside the continued conversation, which is not a rewrite of
history. With the flag off, a changed prompt is a `full` rebuild — `pi-agy`'s
current behaviour.

## Constraints an implementation must respect

1. **The fingerprint format is persisted state.** `pi-agy` writes anchors into
   `agy-sessions.json`. A different byte-level fingerprint invalidates every
   existing record once: the first turn after the upgrade replays a full prompt.
   That is safe by construction (a stale record must degrade to a full prompt,
   never to a wrong delta), but it must be stated in the changelog of both the
   runtime and the adopting adapter.
2. **Order of the ladder is behaviour, not style.** System prompt first, then
   catalog, then transcript length, then prefix fingerprint, then reply anchor.
   A reply that never arrived must be named as such rather than as a rewritten
   history, because that is what tells a user whether to retry or to expect a
   rebuild.
3. **Never compare a fingerprint of a decoded form the adapter cannot reproduce
   byte for byte.** `pi-claude-code` fingerprints wire frames, not Pi messages;
   adopting this record there needs, at minimum, a separate `anchorOf` input.
   That adapter's `tipHash` is the only one that disappears entirely when the
   record is adopted, so it is not a drop-in for the other two.
4. **Keep the capability check out of the fingerprint.** The tool catalog is
   compared as a caller-supplied key (`catalogKey`), not by hashing the tool
   list here, because an adapter's catalog includes vendor-side schemas this
   package cannot see.

## Verification

- Unit tests ported from both existing suites: edited history, shrunk history,
  replaced assistant anchor, no new message, changed prelude, changed catalog.
  Each must be asserted against the *stored* reason, not just the mode.
- Parity test: run the same fixtures through the runtime ladder and the current
  `pi-vibe-acp` / `pi-agy` implementations in their own checkouts and assert the
  same verdicts before deleting either.
- An adopting adapter's own gate, plus `scripts/check-consumer-packs.sh`.

## Why this is a plan, not code

It needs an adopter to be worth anything, and an adopter needs a published
version: both adapters pin an exact runtime version, and `0.3.0` is
unpublished as of this writing. Building the ladder without consuming it would
leave a library API validated only by its own tests.

## Not in scope

`pi-claude-code`'s wire-frame fingerprint, the parked-call request/response
types, and any ACP session identifier: those are protocol, and the runtime does
not speak it.
