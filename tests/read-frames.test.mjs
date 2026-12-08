import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { FrameTooLargeError, readFrames, startAgentProcess } from "../dist/index.js";

const input = (...chunks) => Readable.from(chunks.map((part) => Buffer.from(part)), { objectMode: false });
async function collect(iterable) {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
}

test("decodes split UTF-8 and strips only line delimiters", async () => {
  const emoji = Buffer.from("🐙");
  const source = input(emoji.subarray(0, 2), emoji.subarray(2), "\r", "\n\n a \rb\nlast\r");
  assert.deepEqual(await collect(readFrames(source, { maxFrameBytes: 5 })), ["🐙", "", " a \rb", "last\r"]);
});

test("reassembles UTF-8 lines independently of write boundaries (128 seeded cases)", async () => {
  const alphabet = ["a", "Z", " ", "\t", "雪", "🐙", "\ufeff", "\0"];
  let state = 0x7d1c5e23;
  const choose = (n) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
  for (let run = 0; run < 128; run++) {
    const expected = Array.from({ length: choose(12) }, () =>
      Array.from({ length: choose(24) }, () => alphabet[choose(alphabet.length)]).join(""));
    const raw = Buffer.from(expected.map((line, i) =>
      line + (i === expected.length - 1 && line.length && choose(2) ? "" : choose(2) ? "\r\n" : "\n"),
    ).join(""));
    const chunks = [];
    for (let cursor = 0; cursor < raw.length;) {
      const next = cursor + 1 + choose(13);
      chunks.push(raw.subarray(cursor, next));
      cursor = next;
    }
    const source = Readable.from((async function* () {
      for (const chunk of chunks) {
        yield chunk;
        await setImmediate();
      }
    })(), { objectMode: false });
    const actual = await collect(readFrames(source, { maxFrameBytes: 128 }));
    assert.deepEqual(actual, expected, `case ${run}, seed 0x7d1c5e23`);
  }
});

test("rejects oversized frames before decoding, whether or not LF arrives", async () => {
  for (const chunks of [
    ["private\n"],
    ["private"],
    ["pri", "vate\n"],
    ["雪🐙\n"], // fewer than six UTF-16 code units, seven UTF-8 bytes
    ["123456\r", "\n"],
  ]) {
    const source = input(...chunks);
    await assert.rejects(collect(readFrames(source, { maxFrameBytes: 6 })), (error) => {
      assert.ok(error instanceof FrameTooLargeError);
      assert.equal(error.maxFrameBytes, 6);
      assert.equal(error.message, "Agent frame exceeds 6 bytes");
      return true;
    });
    assert.equal(source.destroyed, true);
  }
  assert.deepEqual(await collect(readFrames(input("123456\n"), { maxFrameBytes: 6 })), ["123456"]);
});

test("rejects an oversized partial frame without waiting for LF or EOF", { timeout: 3000 }, async () => {
  const source = new PassThrough();
  const frames = readFrames(source, { maxFrameBytes: 3 });
  const pending = assert.rejects(frames.next(), FrameTooLargeError);
  try {
    source.write("abc");
    await setImmediate();
    source.write("d");
    await pending;
    assert.equal(source.destroyed, true);
  } finally {
    source.destroy();
  }
});

test("yields before processing the next frame and destroys stdout on early return", async () => {
  const source = new PassThrough();
  source.write("ok\nnot-yet\n");
  const frames = readFrames(source, { maxFrameBytes: 2 });
  assert.deepEqual(await frames.next(), { value: "ok", done: false });
  await frames.return();
  assert.equal(source.destroyed, true);
});

test("aborts pending reads with the caller's reason and closes the stream", { timeout: 3000 }, async () => {
  const source = new PassThrough();
  const controller = new AbortController();
  const reason = new Error("cancel before a frame");
  const closed = new Promise((resolve) => source.once("close", resolve));
  const result = assert.rejects(
    readFrames(source, { maxFrameBytes: 16, signal: controller.signal }).next(),
    (error) => error === reason,
  );
  controller.abort(reason);
  await result;
  await closed;
});

test("abort stops iteration even when the next frame is already buffered", async () => {
  const source = new PassThrough();
  const controller = new AbortController();
  const frames = readFrames(source, { maxFrameBytes: 16, signal: controller.signal });
  source.write("one\ntwo\n");
  assert.equal((await frames.next()).value, "one");
  const reason = new Error("cancel between frames");
  controller.abort(reason);
  await assert.rejects(frames.next(), (error) => error === reason);
  assert.equal(source.destroyed, true);
});

test("validates the input and budget before touching the stream", async () => {
  for (const [source, maxFrameBytes, signal, expected] of [
    [input(), 0, undefined, /maxFrameBytes/u],
    [input(), Infinity, undefined, /maxFrameBytes/u],
    [input(), 1.5, undefined, /maxFrameBytes/u],
    [input().setEncoding("utf8"), 1, undefined, /byte stream/u],
    [Readable.from([]), 1, undefined, /byte stream/u],
    [input(), 1, AbortSignal.abort(new Error("pre-aborted")), /pre-aborted/u],
  ]) {
    await assert.rejects(readFrames(source, { maxFrameBytes, signal }).next(), expected);
    assert.equal(source.destroyed, false);
    assert.equal(source.listenerCount("readable"), 0);
    source.destroy();
  }
});

test("propagates a stream failure rather than emitting an incomplete frame", async () => {
  const source = new PassThrough();
  const failure = new Error("stdout failed");
  const pending = assert.rejects(readFrames(source, { maxFrameBytes: 16 }).next(), (error) => error === failure);
  source.write("incomplete");
  source.destroy(failure);
  await pending;
});

test("reads complete frames from a real worker", { timeout: 8000 }, async () => {
  const worker = startAgentProcess(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    cwd: process.cwd(), env: process.env,
  });
  const reply = { jsonrpc: "2.0", id: 1, result: "雪🐙" };
  try {
    const frames = readFrames(worker.stdout, { maxFrameBytes: 1024 });
    await worker.write(reply);
    assert.deepEqual(JSON.parse((await frames.next()).value), reply);
    await Promise.all([worker.stop(), frames.next().then((last) => assert.equal(last.done, true))]);
  } finally {
    await worker.stop({ graceful: false });
  }
});
