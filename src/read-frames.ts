import { Buffer, constants } from "node:buffer";
import { addAbortSignal, type Readable } from "node:stream";

export interface ReadFramesOptions {
  /** Maximum raw bytes before LF (including CR for CRLF). */
  maxFrameBytes: number;
  signal?: AbortSignal;
}

export class FrameTooLargeError extends RangeError {
  constructor(readonly maxFrameBytes: number) {
    super(`Agent frame exceeds ${maxFrameBytes} bytes`);
    this.name = "FrameTooLargeError";
  }
}

/**
 * Read UTF-8 lines without LF or its preceding CR. Empty lines and a nonempty
 * final line without LF are yielded. JSON parsing belongs to the caller.
 *
 * Use an unencoded byte stream with no other readers. Once reading starts,
 * abort, early return, or framing failure destroys the input stream, not the
 * subprocess. The caller still owns worker teardown.
 */
export async function* readFrames(
  source: Readable,
  { maxFrameBytes, signal }: ReadFramesOptions,
): AsyncGenerator<string, void, void> {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0 || maxFrameBytes > constants.MAX_STRING_LENGTH) {
    throw new RangeError("Invalid maxFrameBytes");
  }
  if (source.readableEncoding !== null || source.readableObjectMode) {
    throw new TypeError("readFrames requires an unencoded byte stream");
  }
  signal?.throwIfAborted();
  if (signal) addAbortSignal(signal, source);

  // Reuse a geometrically grown buffer for split lines. Keep neither a list
  // of fragments nor views that retain old stream chunks across reads.
  let pending = Buffer.alloc(0);
  let used = 0;
  try {
    for await (const chunk of source) {
      if (!Buffer.isBuffer(chunk)) throw new TypeError("readFrames requires byte chunks");
      let start = 0;
      while (start < chunk.length) {
        signal?.throwIfAborted();
        const lf = chunk.indexOf(0x0a, start);
        const end = lf === -1 ? chunk.length : lf;
        const size = used + end - start;
        if (size > maxFrameBytes) throw new FrameTooLargeError(maxFrameBytes);

        if (used === 0 && lf !== -1) {
          yield chunk.toString("utf8", start, end - Number(end > start && chunk[end - 1] === 0x0d));
        } else {
          if (size > pending.length) {
            const grown = Buffer.allocUnsafe(Math.min(maxFrameBytes, Math.max(256, size, pending.length * 2)));
            pending.copy(grown, 0, 0, used);
            pending = grown;
          }
          chunk.copy(pending, used, start, end);
          used = size;
          if (lf !== -1) {
            const line = pending.toString("utf8", 0, used - Number(pending[used - 1] === 0x0d));
            used = 0;
            yield line;
          }
        }
        start = end + 1;
      }
    }
    signal?.throwIfAborted();
    if (used > 0) yield pending.toString("utf8", 0, used);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
