/**
 * Minimal zero-dependency ZIP archive extractor (`node:zlib`) for GitHub Actions
 * OTel telemetry artifacts. Supports stored (method 0) and deflated (method 8) entries
 * with strict decompression bounds against zip bombs.
 */

import { inflateRawSync } from "node:zlib";
import { normalizeArtifactRecord } from "./artifact-normalizer.ts";

export { normalizeArtifactRecord };

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

const EOCD_MIN_SIZE = 22;
const MAX_EOCD_COMMENT_BYTES = 65_535;
const CENTRAL_DIR_FIXED_SIZE = 46;
const LOCAL_HEADER_FIXED_SIZE = 30;

const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;

const MAX_ZIP_ENTRIES = 64;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

export interface ExtractedZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

export interface ExtractZipOptions {
  readonly maxEntries?: number;
  readonly maxEntryBytes?: number;
  readonly maxTotalBytes?: number;
}

function readUint16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] ?? 0) |
      ((buf[offset + 1] ?? 0) << 8) |
      ((buf[offset + 2] ?? 0) << 16) |
      ((buf[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function findEndOfCentralDirectory(buf: Uint8Array): number {
  if (buf.length < EOCD_MIN_SIZE) return -1;
  const minOffset = Math.max(
    0,
    buf.length - EOCD_MIN_SIZE - MAX_EOCD_COMMENT_BYTES,
  );
  for (let i = buf.length - EOCD_MIN_SIZE; i >= minOffset; i -= 1) {
    if (readUint32LE(buf, i) === EOCD_SIGNATURE) {
      const commentLen = readUint16LE(buf, i + 20);
      if (i + EOCD_MIN_SIZE + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Extract regular file entries from a ZIP buffer using Central Directory headers.
 * Skips directory entries and unsupported compression methods safely.
 */
export function extractZipEntries(
  zipBytes: Uint8Array,
  options: ExtractZipOptions = {},
): readonly ExtractedZipEntry[] {
  const maxEntries = Math.max(1, options.maxEntries ?? MAX_ZIP_ENTRIES);
  const maxEntryBytes = Math.max(
    1,
    options.maxEntryBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES,
  );
  const maxTotalBytes = Math.max(
    maxEntryBytes,
    options.maxTotalBytes ?? MAX_TOTAL_UNCOMPRESSED_BYTES,
  );

  const eocdOffset = findEndOfCentralDirectory(zipBytes);
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: End-of-Central-Directory not found");
  }

  const totalEntries = readUint16LE(zipBytes, eocdOffset + 10);
  const centralDirSize = readUint32LE(zipBytes, eocdOffset + 12);
  const centralDirOffset = readUint32LE(zipBytes, eocdOffset + 16);

  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error("Invalid ZIP archive: Central Directory out of bounds");
  }

  const entries: ExtractedZipEntry[] = [];
  let cursor = centralDirOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries && entries.length < maxEntries; i += 1) {
    if (cursor + CENTRAL_DIR_FIXED_SIZE > centralDirOffset + centralDirSize) {
      break;
    }
    if (readUint32LE(zipBytes, cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error("Invalid ZIP archive: corrupt Central Directory header");
    }

    const method = readUint16LE(zipBytes, cursor + 10);
    const compressedSize = readUint32LE(zipBytes, cursor + 20);
    const uncompressedSize = readUint32LE(zipBytes, cursor + 24);
    const fileNameLen = readUint16LE(zipBytes, cursor + 28);
    const extraLen = readUint16LE(zipBytes, cursor + 30);
    const commentLen = readUint16LE(zipBytes, cursor + 32);
    const localHeaderOffset = readUint32LE(zipBytes, cursor + 42);

    const nameStart = cursor + CENTRAL_DIR_FIXED_SIZE;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > zipBytes.length) break;
    const name = UTF8_DECODER.decode(zipBytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    if (name.endsWith("/") || name === "") continue;
    if (method !== METHOD_STORED && method !== METHOD_DEFLATED) continue;
    if (uncompressedSize > maxEntryBytes) continue;
    if (totalUncompressed + uncompressedSize > maxTotalBytes) break;

    if (localHeaderOffset + LOCAL_HEADER_FIXED_SIZE > zipBytes.length) {
      throw new Error("Invalid ZIP archive: Local File Header out of bounds");
    }
    if (readUint32LE(zipBytes, localHeaderOffset) !== LOCAL_FILE_SIGNATURE) {
      throw new Error("Invalid ZIP archive: corrupt Local File Header");
    }

    const localNameLen = readUint16LE(zipBytes, localHeaderOffset + 26);
    const localExtraLen = readUint16LE(zipBytes, localHeaderOffset + 28);
    const dataStart =
      localHeaderOffset +
      LOCAL_HEADER_FIXED_SIZE +
      localNameLen +
      localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new Error("Invalid ZIP archive: compressed payload out of bounds");
    }

    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === METHOD_STORED) {
      data = compressedSlice.slice();
    } else {
      const inflated = inflateRawSync(compressedSlice, {
        maxOutputLength: maxEntryBytes,
      });
      data = new Uint8Array(
        inflated.buffer,
        inflated.byteOffset,
        inflated.byteLength,
      );
    }

    if (totalUncompressed + data.byteLength > maxTotalBytes) break;
    totalUncompressed += data.byteLength;
    entries.push(Object.freeze({ name, data }));
  }

  return Object.freeze(entries);
}

/**
 * Safely parse UTF-8 JSONL text into plain object records, skipping blank or malformed lines.
 */
export function parseJsonlText(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {}
  }
  return out;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Extract run IDs already covered by real OTel spans or `lane-outcome` artifact records.
 */
export function collectRunIdsFromRecords(
  records: readonly Record<string, unknown>[],
  fallbackWorkflowRunId: string | null,
): { readonly spanRunIds: string[]; readonly laneOutcomeRunIds: string[] } {
  const spanIds = new Set<string>();
  const outcomeIds = new Set<string>();
  let hasAnySpan = false;

  for (const rec of records) {
    if (Array.isArray(rec.resourceSpans)) {
      hasAnySpan = true;
      for (const rs of rec.resourceSpans) {
        const scopes = asObj(rs)?.scopeSpans;
        if (!Array.isArray(scopes)) continue;
        for (const ss of scopes) {
          const spans = asObj(ss)?.spans;
          if (!Array.isArray(spans)) continue;
          for (const sp of spans) {
            const attrs = asObj(sp)?.attributes;
            if (!Array.isArray(attrs)) continue;
            for (const attrEntry of attrs) {
              const attr = asObj(attrEntry);
              if (attr?.key !== "cicd.pipeline.run.id") continue;
              const val = asObj(attr.value);
              const rawId = val?.stringValue ?? val?.intValue;
              if (rawId !== undefined && String(rawId).trim() !== "") {
                spanIds.add(String(rawId).trim());
              }
            }
          }
        }
      }
      continue;
    }
    if (rec.kind === "lane-outcome" && rec.runId != null) {
      const idStr = String(rec.runId).trim();
      if (!idStr) continue;
      outcomeIds.add(idStr);
      if (typeof rec.traceId === "string" && typeof rec.spanId === "string") {
        spanIds.add(idStr);
        hasAnySpan = true;
      }
    }
  }

  if (fallbackWorkflowRunId && hasAnySpan && spanIds.size === 0) {
    spanIds.add(fallbackWorkflowRunId);
  }
  return { spanRunIds: [...spanIds], laneOutcomeRunIds: [...outcomeIds] };
}

function parseJsonEntryRecords(text: string): Record<string, unknown>[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter(
      (item): item is Record<string, unknown> => asObj(item) !== null,
    );
  } catch {
    return [];
  }
}

/**
 * Unpack a downloaded telemetry artifact ZIP into normalized JSONL/JSON records and covered run IDs.
 */
export function parseTelemetryArtifactZip(
  zipBytes: Uint8Array,
  art: Record<string, unknown>,
  repoKey: string,
): {
  readonly records: readonly Record<string, unknown>[];
  readonly spanRunIds: readonly string[];
  readonly laneOutcomeRunIds: readonly string[];
} {
  const parsedRecords: Record<string, unknown>[] = [];
  for (const entry of extractZipEntries(zipBytes)) {
    const lowerName = entry.name.toLowerCase();
    const rawRecords = lowerName.endsWith(".jsonl")
      ? parseJsonlText(UTF8_DECODER.decode(entry.data))
      : lowerName.endsWith(".json")
        ? parseJsonEntryRecords(UTF8_DECODER.decode(entry.data))
        : null;
    if (!rawRecords) continue;
    for (const rec of rawRecords) {
      if (rec.kind === "kpi-rollup") continue;
      const normalized = normalizeArtifactRecord(rec);
      if (
        lowerName.endsWith(".json") &&
        !Array.isArray(normalized.resourceSpans) &&
        normalized.kind !== "lane-outcome"
      ) {
        continue;
      }
      if (
        !Array.isArray(normalized.resourceSpans) &&
        (typeof normalized.repository !== "string" ||
          normalized.repository.trim() === "" ||
          normalized.repository.trim().toLowerCase() === "unknown")
      ) {
        parsedRecords.push(
          Object.freeze({ ...normalized, repository: repoKey }),
        );
      } else {
        parsedRecords.push(normalized);
      }
    }
  }
  const wfRun = asObj(art.workflow_run);
  const fallbackRunId = typeof wfRun?.id === "number" ? String(wfRun.id) : null;
  const runIds = collectRunIdsFromRecords(parsedRecords, fallbackRunId);
  return Object.freeze({
    records: Object.freeze(parsedRecords),
    spanRunIds: Object.freeze(runIds.spanRunIds),
    laneOutcomeRunIds: Object.freeze(runIds.laneOutcomeRunIds),
  });
}
