import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, digest, textFingerprint } from "../dist/index.js";

test("canonical JSON ignores property order at every depth", () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: 4, c: [3, { f: 6, e: 5 }] } }),
    canonicalJson({ a: { c: [3, { e: 5, f: 6 }], d: 4 }, b: 1 }),
  );
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test("canonical JSON keeps array order, which is content", () => {
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  assert.notEqual(digest([1, 2]), digest([2, 1]));
});

test("canonical JSON drops undefined members but keeps null", () => {
  assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }));
  assert.equal(canonicalJson({ a: null }), '{"a":null}');
  // A member that is present but undefined is not the same value as null.
  assert.notEqual(canonicalJson({ a: undefined }), canonicalJson({ a: null }));
  assert.equal(canonicalJson(undefined), "null");
  assert.equal(canonicalJson(null), "null");
});

test("canonical ordering is by code unit, not locale", () => {
  // "Z" < "a" by code unit; locale collation usually puts them the other way.
  assert.equal(canonicalJson({ a: 1, Z: 2 }), '{"Z":2,"a":1}');
});

test("digest separates values that only look alike", () => {
  assert.notEqual(digest({ n: 1 }), digest({ n: "1" }));
  assert.notEqual(digest({}), digest([]));
  assert.equal(digest({ n: 1 }), digest({ n: 1 }));
});

test("digest output is pinned, so a change in the format is visible", () => {
  // Adapters persist these hashes in state files; changing the canonical form
  // silently invalidates every stored record.
  assert.equal(digest({ two: 2, one: "1" }), "09ee4df71b62ef4abbcb9c2a7507064ab7c399057b78d8e32acc8d41b49a0d91");
});

test("text fingerprint carries the length and a fixed-width hash", () => {
  const sample = "Stay brief and never edit without asking.";
  assert.equal(textFingerprint(sample), textFingerprint(sample));
  assert.match(textFingerprint(sample), /^s\d+-[0-9a-f]{16}$/);
  assert.equal(textFingerprint(sample).split("-")[0], `s${sample.length}`);
  assert.notEqual(textFingerprint(sample), textFingerprint(`${sample}.`));
  assert.notEqual(textFingerprint(""), textFingerprint(" "));
});
