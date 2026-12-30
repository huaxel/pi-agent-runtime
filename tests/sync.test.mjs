import assert from "node:assert/strict";
import test from "node:test";

import { anchorOf, decideReuse } from "../dist/index.js";

function makeSync(inputs, assistant, overrides = {}) {
  const inputAnchor = anchorOf(inputs);
  const assistantAnchor = anchorOf([assistant]);
  return {
    systemPromptHash: "sys-v1",
    catalogKey: "cat-v1",
    syncedInputCount: inputAnchor.count,
    syncedInputFingerprint: inputAnchor.fingerprint,
    syncedAssistantFingerprint: assistantAnchor.fingerprint,
    ...overrides,
  };
}

const u1 = { role: "user", content: "hello" };
const a1 = { role: "assistant", content: "hi there" };
const u2 = { role: "user", content: "next question" };

test("anchorOf ignores system messages and is invariant to object key order", () => {
  const a = anchorOf([
    { role: "system", content: "prompt 1" },
    { role: "user", content: { b: 2, a: 1 } },
  ]);
  const b = anchorOf([
    { role: "system", content: "prompt 2" },
    { role: "user", content: { a: 1, b: 2 } },
  ]);
  assert.equal(a.count, 1);
  assert.equal(a.fingerprint, b.fingerprint);
});

test("decideReuse returns delta when prefix, assistant anchor, prompt, and catalog match", () => {
  const sync = makeSync([u1], a1);
  const decision = decideReuse(sync, {
    systemPromptHash: "sys-v1",
    catalogKey: "cat-v1",
    messages: [{ role: "system", content: "ignored" }, u1, a1, u2],
  });
  assert.deepEqual(decision, { kind: "delta", from: 2 });
});

test("decideReuse handles missing sync record as no-completed-turn", () => {
  assert.deepEqual(
    decideReuse(undefined, { systemPromptHash: "sys-v1", catalogKey: "cat-v1", messages: [u1] }),
    { kind: "full", reason: "no-completed-turn" },
  );
  assert.deepEqual(
    decideReuse(
      {
        systemPromptHash: "sys-v1",
        catalogKey: "cat-v1",
        syncedInputCount: 1,
        syncedInputFingerprint: "",
        syncedAssistantFingerprint: "abc",
      },
      { systemPromptHash: "sys-v1", catalogKey: "cat-v1", messages: [u1, a1, u2] },
    ),
    { kind: "full", reason: "no-completed-turn" },
  );
});

test("decideReuse handles instructions-changed both strictly and with instructionsReplenishable", () => {
  const sync = makeSync([u1], a1);
  assert.deepEqual(
    decideReuse(sync, { systemPromptHash: "sys-v2", catalogKey: "cat-v1", messages: [u1, a1, u2] }),
    { kind: "full", reason: "instructions-changed" },
  );
  assert.deepEqual(
    decideReuse(
      sync,
      { systemPromptHash: "sys-v2", catalogKey: "cat-v1", messages: [u1, a1, u2] },
      { instructionsReplenishable: true },
    ),
    { kind: "delta", from: 2, instructionsChanged: true },
  );
});

test("decideReuse reports catalog-changed before transcript checks", () => {
  const sync = makeSync([u1], a1);
  assert.deepEqual(
    decideReuse(sync, { systemPromptHash: "sys-v1", catalogKey: "cat-v2", messages: [] }),
    { kind: "full", reason: "catalog-changed" },
  );
});

test("decideReuse detects shrunk history, edited prefix, missing reply, and edited reply as history-rewritten", () => {
  const sync = makeSync([u1], a1);

  // Shrunk history
  assert.deepEqual(
    decideReuse(sync, { systemPromptHash: "sys-v1", catalogKey: "cat-v1", messages: [] }),
    { kind: "full", reason: "history-rewritten" },
  );

  // Edited prefix
  assert.deepEqual(
    decideReuse(sync, {
      systemPromptHash: "sys-v1",
      catalogKey: "cat-v1",
      messages: [{ role: "user", content: "edited" }, a1, u2],
    }),
    { kind: "full", reason: "history-rewritten" },
  );

  // Missing assistant reply
  assert.deepEqual(
    decideReuse(sync, { systemPromptHash: "sys-v1", catalogKey: "cat-v1", messages: [u1] }),
    { kind: "full", reason: "history-rewritten" },
  );

  // Non-assistant at reply slot
  assert.deepEqual(
    decideReuse(sync, { systemPromptHash: "sys-v1", catalogKey: "cat-v1", messages: [u1, u2] }),
    { kind: "full", reason: "history-rewritten" },
  );

  // Replaced assistant reply
  assert.deepEqual(
    decideReuse(sync, {
      systemPromptHash: "sys-v1",
      catalogKey: "cat-v1",
      messages: [u1, { role: "assistant", content: "different reply" }, u2],
    }),
    { kind: "full", reason: "history-rewritten" },
  );
});

test("decideReuse reports no-new-message when prefix and reply match with nothing after", () => {
  const sync = makeSync([u1], a1);
  assert.deepEqual(
    decideReuse(sync, { systemPromptHash: "sys-v1", catalogKey: "cat-v1", messages: [u1, a1] }),
    { kind: "full", reason: "no-new-message" },
  );
});
