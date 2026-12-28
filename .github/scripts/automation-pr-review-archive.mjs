import { inflateRawSync } from "node:zlib";

export const MAX_REVIEW_STATE_BYTES = 1024 * 1024;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;

function findZipEndOfCentralDirectory(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) return i;
  }
  return -1;
}

function readZipEntryData(buf, localOffset, compressedSize, method) {
  if (
    localOffset < 0 ||
    localOffset + 30 > buf.length ||
    buf.readUInt32LE(localOffset) !== ZIP_LOC_SIG
  ) {
    throw new Error("Invalid zip local file header");
  }
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > buf.length) throw new Error("Truncated zip entry");
  const slice = buf.subarray(dataStart, dataEnd);
  if (method === 0) return slice;
  if (method === 8) {
    return inflateRawSync(slice, { maxOutputLength: MAX_REVIEW_STATE_BYTES });
  }
  throw new Error(`Unsupported zip compression method: ${method}`);
}

/** Safely extract `review-state.json` from a GitHub Actions artifact zip buffer. */
export function extractReviewStateFromZipBuffer(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  const eocdOffset = findZipEndOfCentralDirectory(buf);
  if (eocdOffset < 0) throw new Error("Missing zip EOCD header");
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== ZIP_CEN_SIG) {
      throw new Error("Invalid zip central directory entry");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name !== "review-state.json") continue;
    if (uncompressedSize > MAX_REVIEW_STATE_BYTES) {
      throw new Error("review-state.json exceeds maximum allowed size");
    }
    const content = readZipEntryData(buf, localOffset, compressedSize, method);
    if (content.length > MAX_REVIEW_STATE_BYTES) {
      throw new Error("review-state.json decompressed payload exceeds cap");
    }
    return JSON.parse(content.toString("utf8"));
  }
  throw new Error("review-state.json not found in artifact archive");
}
