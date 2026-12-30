import assert from "node:assert/strict";
import test from "node:test";

import {
  bridgeToolsFingerprint,
  normalizeBridgeInputSchema,
  POLL_TOOL_NAME,
  projectBridgeTools,
} from "../dist/mcp/index.js";

test("normalizeBridgeInputSchema unwraps nullable oneOf/anyOf and disjoint allOf, preserves ambiguous roots", () => {
  assert.deepEqual(normalizeBridgeInputSchema(undefined), { type: "object", properties: {} });
  assert.deepEqual(normalizeBridgeInputSchema("not-an-object"), { type: "object", properties: {} });
  assert.deepEqual(normalizeBridgeInputSchema({}), { type: "object", properties: {} });
  assert.deepEqual(normalizeBridgeInputSchema({ type: "object" }), { type: "object", properties: {} });
  assert.deepEqual(normalizeBridgeInputSchema({ type: "object", additionalProperties: false }), {
    type: "object",
    additionalProperties: false,
    properties: {},
  });
  assert.deepEqual(normalizeBridgeInputSchema({ type: "string" }), { type: "object", properties: {} });

  const nullable = {
    anyOf: [
      { type: "null" },
      { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    ],
  };
  assert.deepEqual(normalizeBridgeInputSchema(nullable), {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  });

  const disjointAllOf = {
    allOf: [
      { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
      { type: "object", properties: { b: { type: "number" } }, required: ["b"] },
    ],
  };
  assert.deepEqual(normalizeBridgeInputSchema(disjointAllOf), {
    type: "object",
    properties: { a: { type: "string" }, b: { type: "number" } },
    required: ["a", "b"],
  });

  const overlappingAllOf = {
    allOf: [
      { type: "object", properties: { a: { type: "string" } } },
      { type: "object", properties: { a: { minLength: 1 } } },
    ],
  };
  assert.deepEqual(normalizeBridgeInputSchema(overlappingAllOf), overlappingAllOf);

  const ambiguousOneOf = {
    oneOf: [
      { type: "object", properties: { a: { type: "string" } } },
      { type: "object", properties: { b: { type: "number" } } },
    ],
  };
  assert.deepEqual(normalizeBridgeInputSchema(ambiguousOneOf), ambiguousOneOf);
});

test("projectBridgeTools sanitizes, excludes, renames reserved collisions, and sorts deterministically", () => {
  const reserved = new Set([POLL_TOOL_NAME, `${POLL_TOOL_NAME}_pi`]);
  const projected = projectBridgeTools(
    [
      { name: "z.tool/name", description: "Z tool", parameters: { type: "object", properties: {} } },
      { name: "vibe_self", description: "Excluded" },
      { name: POLL_TOOL_NAME, description: "Collides with reserved" },
      { name: "alpha", description: "   ", parameters: undefined },
    ],
    {
      reserved,
      exclude: (name) => name.startsWith("vibe_"),
    },
  );

  assert.deepEqual(
    projected.map((t) => [t.name, t.piName, t.description]),
    [
      ["alpha", "alpha", "Pi tool alpha"],
      [`${POLL_TOOL_NAME}_pi2`, POLL_TOOL_NAME, "Collides with reserved"],
      ["z_tool_name", "z.tool/name", "Z tool"],
    ],
  );

  // Permuted input produces identical fingerprint.
  const reversed = projectBridgeTools(
    [
      { name: "alpha", description: "   ", parameters: undefined },
      { name: POLL_TOOL_NAME, description: "Collides with reserved" },
      { name: "z.tool/name", description: "Z tool", parameters: { type: "object", properties: {} } },
    ],
    { reserved },
  );
  assert.equal(bridgeToolsFingerprint(projected), bridgeToolsFingerprint(reversed));
});

test("projectBridgeTools respects maxTools", () => {
  const tools = Array.from({ length: 5 }, (_, i) => ({ name: `t${i}` }));
  assert.equal(projectBridgeTools(tools, { maxTools: 3 }).length, 3);
});
