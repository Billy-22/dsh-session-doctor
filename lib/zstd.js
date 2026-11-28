/**
 * Zstandard frame surgery for DeepSeek Harness session logs.
 *
 * The JSONL session backend stores one header frame followed by event frames.
 * A crash can leave the physical tail torn mid-frame; this module walks the
 * container itself (rather than trusting the compressed stream) so a torn
 * frame can be located and dropped without losing the committed prefix.
 *
 * Pure Node: no `@deepseek-ai/*` imports, so the standalone CLI works outside
 * the harness and the plugin engine stays testable in isolation.
 *
 * @module dsh-session-doctor/zstd
 */
import zlib from "node:zlib";

/** Whether this runtime exposes Zstandard in `node:zlib` (Node >= 22.15 / 24). */
export const ZSTD_SUPPORTED =
  typeof zlib.zstdDecompressSync === "function" && typeof zlib.zstdCompressSync === "function";

const FRAME_MAGIC = 0xfd2fb528;
const SKIPPABLE_MIN = 0x184d2a50;
const SKIPPABLE_MAX = 0x184d2a5f;

/**
 * Compress with a content checksum, matching the harness writer.
 * @param {Buffer} input - plaintext bytes.
 * @returns {Buffer} one compressed frame.
 */
export function compressFrame(input) {
  return zlib.zstdCompressSync(input, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
}

/**
 * Locate every frame boundary in a Zstandard container.
 * A frame whose declared blocks run past the end of the file is reported as
 * `tornStart` and excluded from `spans`.
 * @param {Buffer} buf - the artifact bytes.
 * @returns {{spans: Array<{start: number, end: number}>, tornStart: number|null, error: string|null}}
 *   complete frame spans, the offset of an incomplete tail frame, or a structural error.
 */
export function frameSpans(buf) {
  const spans = [];
  let off = 0;
  while (off < buf.length) {
    const start = off;
    if (buf.length - off < 4) return { spans, tornStart: start, error: null };
    const magic = buf.readUInt32LE(off);
    if (magic >= SKIPPABLE_MIN && magic <= SKIPPABLE_MAX) {
      if (buf.length - off < 8) return { spans, tornStart: start, error: null };
      const size = buf.readUInt32LE(off + 4);
      off += 8 + size;
      if (off > buf.length) return { spans, tornStart: start, error: null };
      spans.push({ start, end: off });
      continue;
    }
    if (magic !== FRAME_MAGIC) return { spans, tornStart: null, error: `bad frame magic 0x${magic.toString(16)} at byte ${off}` };
    off += 4;
    if (off >= buf.length) return { spans, tornStart: start, error: null };
    const descriptor = buf[off];
    off += 1;
    const contentSizeFlag = descriptor >> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictIdFlag = descriptor & 3;
    const dictIdBytes = dictIdFlag === 3 ? 4 : dictIdFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    off += (singleSegment ? 0 : 1) + dictIdBytes + contentSizeBytes;
    for (;;) {
      if (buf.length - off < 3) return { spans, tornStart: start, error: null };
      const blockHeader = buf.readUIntLE(off, 3);
      off += 3;
      const last = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) return { spans, tornStart: null, error: `reserved block type at byte ${off}` };
      off += blockType === 1 ? 1 : blockSize;
      if (off > buf.length) return { spans, tornStart: start, error: null };
      if (last) break;
    }
    if (checksum) {
      off += 4;
      if (off > buf.length) return { spans, tornStart: start, error: null };
    }
    spans.push({ start, end: off });
  }
  return { spans, tornStart: null, error: null };
}

/**
 * Inflate every complete frame and join the plaintext.
 *
 * A torn physical tail is reported through `tornStart` but is not an error:
 * the committed prefix is every complete frame, and that prefix is what the
 * caller can still read, validate, and rewrite.
 * @param {Buffer} buf - artifact bytes.
 * @param {number} [limit] - maximum plaintext bytes to accumulate.
 * @returns {{text: string|null, spans: Array<{start: number, end: number}>, tornStart: number|null, error: string|null}}
 */
export function inflateLog(buf, limit = 512 * 1024 * 1024) {
  const scanned = frameSpans(buf);
  const { spans, tornStart, error } = scanned;
  if (error !== null) return { text: null, spans, tornStart, error };
  if (!ZSTD_SUPPORTED) return { text: null, spans, tornStart, error: "this Node runtime has no zlib Zstandard support" };
  const parts = [];
  let total = 0;
  let cut = spans.length;
  for (const [index, span] of spans.entries()) {
    let plain;
    try {
      plain = zlib.zstdDecompressSync(buf.subarray(span.start, span.end));
    } catch (failure) {
      // A failing final frame is indistinguishable from a torn tail in practice.
      if (span.end === buf.length) {
        cut = index;
        break;
      }
      return { text: null, spans, tornStart, error: `frame at byte ${span.start} is corrupt: ${String(failure)}` };
    }
    total += plain.length;
    if (total > limit) return { text: null, spans, tornStart, error: `log exceeds ${limit} plaintext bytes` };
    parts.push(plain);
  }
  const usable = spans.slice(0, cut);
  return {
    text: Buffer.concat(parts).toString("utf8"),
    spans: usable,
    tornStart: cut < spans.length ? spans[cut].start : tornStart,
    error: null,
  };
}

/**
 * Re-encode a text log as one header frame plus 4-event frames, as the harness writes it.
 * @param {string} headerLine - the single JSON header line.
 * @param {Array<object>} events - decoded events in sequence order.
 * @param {number} [eventsPerFrame] - events per compressed frame.
 * @returns {Buffer} the artifact bytes.
 */
export function deflateLog(headerLine, events, eventsPerFrame = 4) {
  const frames = [compressFrame(Buffer.from(headerLine + "\n", "utf8"))];
  let pending = "";
  let count = 0;
  for (const event of events) {
    pending += JSON.stringify(event) + "\n";
    count += 1;
    if (count % eventsPerFrame === 0) {
      frames.push(compressFrame(Buffer.from(pending, "utf8")));
      pending = "";
    }
  }
  if (pending.length > 0) frames.push(compressFrame(Buffer.from(pending, "utf8")));
  return Buffer.concat(frames);
}
