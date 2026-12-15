import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { evictLeastRecent, IdleReaper } from "../dist/index.js";

const IDLE_MS = 10;

test("an idle token is reaped once, after its idle interval", async () => {
  const reaped = [];
  const reaper = new IdleReaper({ idleMs: IDLE_MS, onIdle: (key, token) => reaped.push([key, token]) });
  reaper.arm("a", { id: 1 });
  assert.equal(reaper.armed("a"), true);
  await delay(IDLE_MS * 3);
  assert.deepEqual(reaped, [["a", { id: 1 }]]);
  assert.equal(reaper.armed("a"), false);
  reaper.clear();
});

test("a token that owns work is kept and checked again, not reaped beneath it", async () => {
  const reaped = [];
  let busy = true;
  const reaper = new IdleReaper({
    idleMs: IDLE_MS,
    onIdle: (key) => reaped.push(key),
    ownsWork: () => busy,
  });
  reaper.arm("a", {});
  await delay(IDLE_MS * 4);
  assert.deepEqual(reaped, [], "an owned token must survive its idle clock");
  assert.equal(reaper.armed("a"), true, "the check re-arms instead of dropping the clock");
  busy = false;
  await delay(IDLE_MS * 4);
  assert.deepEqual(reaped, ["a"]);
  reaper.clear();
});

test("a replaced token is never reaped on its replacement's arm", async () => {
  const reaped = [];
  const reaper = new IdleReaper({ idleMs: IDLE_MS, onIdle: (key, token) => reaped.push(token.id) });
  reaper.arm("a", { id: "old" });
  reaper.arm("a", { id: "new" });
  await delay(IDLE_MS * 3);
  assert.deepEqual(reaped, ["new"]);
  reaper.clear();
});

test("forgetting a token cancels its clock", async () => {
  const reaped = [];
  const reaper = new IdleReaper({ idleMs: IDLE_MS, onIdle: (key) => reaped.push(key) });
  reaper.arm("a", {});
  reaper.forget("a");
  assert.equal(reaper.armed("a"), false);
  await delay(IDLE_MS * 3);
  assert.deepEqual(reaped, []);
});

test("an idle limit of zero disables reaping without tracking anything", async () => {
  const reaped = [];
  const reaper = new IdleReaper({ idleMs: 0, onIdle: (key) => reaped.push(key) });
  reaper.arm("a", {});
  assert.equal(reaper.armed("a"), false);
  await delay(IDLE_MS);
  assert.deepEqual(reaped, []);
});

test("clear stops every clock", async () => {
  const reaped = [];
  const reaper = new IdleReaper({ idleMs: IDLE_MS, onIdle: (key) => reaped.push(key) });
  reaper.arm("a", {});
  reaper.arm("b", {});
  reaper.clear();
  await delay(IDLE_MS * 3);
  assert.deepEqual(reaped, []);
});

test("eviction takes the oldest entry that may be evicted", () => {
  const entries = new Map([
    ["a", { used: 30 }],
    ["b", { used: 10 }],
    ["c", { used: 20 }],
  ]);
  assert.deepEqual(evictLeastRecent(entries, { age: (value) => value.used }), ["b", { used: 10 }]);
  assert.equal(entries.has("b"), false);
  assert.equal(entries.size, 2);
});

test("eviction skips entries the pool may not lose", () => {
  const entries = new Map([
    ["busy", { used: 1, busy: true }],
    ["idle", { used: 9, busy: false }],
  ]);
  assert.deepEqual(
    evictLeastRecent(entries, { age: (value) => value.used, canEvict: (value) => !value.busy }),
    ["idle", { used: 9, busy: false }],
  );
});

test("eviction reports when every entry is protected, and removes nothing", () => {
  const entries = new Map([["busy", { used: 1 }]]);
  assert.equal(evictLeastRecent(entries, { age: (value) => value.used, canEvict: () => false }), undefined);
  assert.equal(entries.size, 1);
  assert.equal(evictLeastRecent(new Map(), { age: () => 0 }), undefined);
});
