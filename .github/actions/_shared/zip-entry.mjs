import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

const endRecord = {
  signature: 0x06054b50,
  bytes: 22,
  count: 10,
  size: 12,
  offset: 16,
  comment: 20,
};
const central = {
  signature: 0x02014b50,
  bytes: 46,
  flags: 8,
  method: 10,
  crc: 16,
  compressed: 20,
  size: 24,
  name: 28,
  extra: 30,
  comment: 32,
  offset: 42,
};
const local = {
  signature: 0x04034b50,
  bytes: 30,
  flags: 6,
  method: 8,
  crc: 14,
  compressed: 18,
  size: 22,
  name: 26,
  extra: 28,
};
const maxCommentBytes = 65535;
const dataDescriptor = 0x08;
const encrypted = 0x01;
const stored = 0;
const deflated = 8;

function directory(buf) {
  const min = Math.max(0, buf.length - endRecord.bytes - maxCommentBytes);
  for (let offset = buf.length - endRecord.bytes; offset >= min; offset--) {
    if (buf.readUInt32LE(offset) !== endRecord.signature) continue;
    const comment = buf.readUInt16LE(offset + endRecord.comment);
    if (offset + endRecord.bytes + comment !== buf.length) continue;
    const count = buf.readUInt16LE(offset + endRecord.count);
    const size = buf.readUInt32LE(offset + endRecord.size);
    const start = buf.readUInt32LE(offset + endRecord.offset);
    if (start + size === offset) return { count, start, end: offset };
  }
  return null;
}

function readHeader(buf, cursor, end) {
  if (cursor + central.bytes > end || buf.readUInt32LE(cursor) !== central.signature) return null;
  const start = cursor + central.bytes;
  const nameEnd = start + buf.readUInt16LE(cursor + central.name);
  const next =
    nameEnd + buf.readUInt16LE(cursor + central.extra) + buf.readUInt16LE(cursor + central.comment);
  if (next > end) return null;
  return {
    name: buf.toString("utf8", start, nameEnd),
    flags: buf.readUInt16LE(cursor + central.flags),
    method: buf.readUInt16LE(cursor + central.method),
    crc: buf.readUInt32LE(cursor + central.crc),
    compressed: buf.readUInt32LE(cursor + central.compressed),
    size: buf.readUInt32LE(cursor + central.size),
    offset: buf.readUInt32LE(cursor + central.offset),
    next,
  };
}

function readEntry(buf, entry, end, maxOutputLength) {
  const { offset, flags, method, compressed, size, crc } = entry;
  if (size > maxOutputLength || offset + local.bytes > end || flags & encrypted) return null;
  if (
    buf.readUInt32LE(offset) !== local.signature ||
    buf.readUInt16LE(offset + local.method) !== method ||
    buf.readUInt16LE(offset + local.flags) !== flags
  )
    return null;
  if (
    !(flags & dataDescriptor) &&
    (buf.readUInt32LE(offset + local.compressed) !== compressed ||
      buf.readUInt32LE(offset + local.size) !== size ||
      buf.readUInt32LE(offset + local.crc) !== crc)
  )
    return null;
  const nameStart = offset + local.bytes;
  const nameEnd = nameStart + buf.readUInt16LE(offset + local.name);
  const start = nameEnd + buf.readUInt16LE(offset + local.extra);
  if (start + compressed > end || buf.toString("utf8", nameStart, nameEnd) !== entry.name)
    return null;
  return decode(buf.subarray(start, start + compressed), entry, maxOutputLength);
}

function decode(payload, { method, size, crc }, maxOutputLength) {
  let result;
  if (method === stored) result = payload;
  else if (method === deflated) {
    try {
      result = inflateRawSync(payload, { maxOutputLength });
    } catch {
      return null;
    }
  } else return null;
  return result.length === size && crc32(result) === crc ? result.toString("utf8") : null;
}

function matches(name, target) {
  return (
    !path.win32.isAbsolute(name) &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    !name.split("/").includes("..") &&
    path.posix.basename(name) === target
  );
}

export function extractFileFromZipBuffer(
  zipBuffer,
  targetFilename,
  { maxZipBytes, maxEntryBytes },
) {
  if (zipBuffer.byteLength > maxZipBytes) return null;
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
  return found && cursor === index.end ? readEntry(buf, found, index.start, maxEntryBytes) : null;
}
