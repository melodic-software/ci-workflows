import path from "node:path";
import { inflateRawSync } from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;

const endBytes = 22;
const maxCommentBytes = 65535;
const centralBytes = 46;
const localBytes = 30;
const stored = 0;
const deflated = 8;

function directory(buf) {
  const min = Math.max(0, buf.length - endBytes - maxCommentBytes);
  for (let offset = buf.length - endBytes; offset >= min; offset--) {
    if (buf.readUInt32LE(offset) !== EOCD_SIG) continue;
    const count = buf.readUInt16LE(offset + 10);
    const size = buf.readUInt32LE(offset + 12);
    const start = buf.readUInt32LE(offset + 16);
    if (start + size <= offset) return { count, start, end: start + size };
  }
  return null;
}

function readHeader(buf, cursor, end) {
  if (cursor + centralBytes > end || buf.readUInt32LE(cursor) !== CENTRAL_DIR_SIG) return null;
  const start = cursor + centralBytes;
  const nameEnd = start + buf.readUInt16LE(cursor + 28);
  const next = nameEnd + buf.readUInt16LE(cursor + 30) + buf.readUInt16LE(cursor + 32);
  if (next > end) return null;
  return {
    name: buf.toString("utf8", start, nameEnd),
    method: buf.readUInt16LE(cursor + 10),
    compressed: buf.readUInt32LE(cursor + 20),
    size: buf.readUInt32LE(cursor + 24),
    offset: buf.readUInt32LE(cursor + 42),
    next,
  };
}

function readEntry(buf, entry, maxOutputLength) {
  const { offset, method, compressed, size } = entry;
  if (size > maxOutputLength || offset + localBytes > buf.length) return null;
  if (buf.readUInt32LE(offset) !== LOCAL_HEADER_SIG) return null;
  const start = offset + localBytes + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
  if (start + compressed > buf.length) return null;
  const payload = buf.subarray(start, start + compressed);
  if (method === stored && compressed === size) return payload.toString("utf8");
  if (method !== deflated) return null;
  const result = inflateRawSync(payload, { maxOutputLength });
  return result.length === size ? result.toString("utf8") : null;
}

function matches(name, target) {
  return (
    !name.startsWith("/") &&
    !name.includes("\\") &&
    !name.split("/").includes("..") &&
    path.posix.basename(name) === target
  );
}

export function extractFileFromZipBuffer(
  zipBuffer,
  targetFilename,
  { maxZipBytes, maxEntryBytes },
) {
  if (zipBuffer.length > maxZipBytes) return null;
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const index = directory(buf);
  if (!index) return null;
  let cursor = index.start;
  let found;
  for (let i = 0; i < index.count; i++) {
    const entry = readHeader(buf, cursor, index.end);
    if (!entry) return null;
    if (matches(entry.name, targetFilename)) {
      if (found) return null;
      found = entry;
    }
    cursor = entry.next;
  }
  return found ? readEntry(buf, found, maxEntryBytes) : null;
}
