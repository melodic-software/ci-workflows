import zlib from "node:zlib";

export const MAX_ARTIFACT_ZIP_BYTES = 5 * 1024 * 1024;
export const MAX_OTEL_ENTRY_BYTES = 256 * 1024;
const MAX_ZIP_ENTRIES = 32;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;

function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === "string") return Buffer.from(raw, "utf8");
  return null;
}

function findZipEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_SIG) return offset;
  }
  return -1;
}

function inflateZipEntry(buf, localOffset, method, compressedSize) {
  if (
    compressedSize > MAX_OTEL_ENTRY_BYTES ||
    localOffset + 30 > buf.length ||
    buf.readUInt32LE(localOffset) !== ZIP_LOCAL_SIG
  ) {
    return null;
  }
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > buf.length) return null;
  const payload = buf.subarray(dataStart, dataEnd);
  if (method === 0) {
    return payload.length > MAX_OTEL_ENTRY_BYTES ? null : payload.toString("utf8");
  }
  if (method === 8) {
    return zlib.inflateRawSync(payload, { maxOutputLength: MAX_OTEL_ENTRY_BYTES }).toString("utf8");
  }
  return null;
}

function readCentralDirEntry(buf, cursor, eocdOffset) {
  if (buf.readUInt32LE(cursor) !== ZIP_CD_SIG) return null;
  const nameLen = buf.readUInt16LE(cursor + 28);
  const extraLen = buf.readUInt16LE(cursor + 30);
  const commentLen = buf.readUInt16LE(cursor + 32);
  const nameStart = cursor + 46;
  const nameEnd = nameStart + nameLen;
  if (nameEnd > eocdOffset) return null;
  return {
    nextCursor: nameEnd + extraLen + commentLen,
    name: buf.subarray(nameStart, nameEnd).toString("utf8"),
    method: buf.readUInt16LE(cursor + 10),
    compressedSize: buf.readUInt32LE(cursor + 20),
    uncompressedSize: buf.readUInt32LE(cursor + 24),
    localOffset: buf.readUInt32LE(cursor + 42),
  };
}

function tryReadJsonlEntry(buf, header) {
  if (
    header.name.endsWith("/") ||
    !header.name.endsWith(".jsonl") ||
    header.uncompressedSize > MAX_OTEL_ENTRY_BYTES ||
    header.compressedSize > MAX_OTEL_ENTRY_BYTES
  ) {
    return null;
  }
  try {
    const text = inflateZipEntry(buf, header.localOffset, header.method, header.compressedSize);
    return text === null ? null : { name: header.name, text };
  } catch {
    return null;
  }
}

export function extractZipJsonlEntries(raw) {
  const buf = toBuffer(raw);
  if (!buf || buf.length === 0 || buf.length > MAX_ARTIFACT_ZIP_BYTES) return [];
  const eocdOffset = buf.length >= 22 ? findZipEocdOffset(buf) : -1;
  if (eocdOffset < 0) {
    return [{ name: "raw.jsonl", text: buf.subarray(0, MAX_OTEL_ENTRY_BYTES).toString("utf8") }];
  }
  const totalEntries = Math.min(buf.readUInt16LE(eocdOffset + 10), MAX_ZIP_ENTRIES);
  let cursor = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  for (let idx = 0; idx < totalEntries && cursor + 46 <= eocdOffset; idx += 1) {
    const header = readCentralDirEntry(buf, cursor, eocdOffset);
    if (header === null) break;
    cursor = header.nextCursor;
    const entry = tryReadJsonlEntry(buf, header);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}
