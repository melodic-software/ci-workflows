/**
 * Bounded incremental JSONL file tailer for `sse-events.ts`.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";

const TAIL_READ_CHUNK_BYTES = 64 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface JsonlFileTailer {
  readonly poll: (broadcast: boolean) => void;
}

/**
 * Create an incremental JSONL tailer that tracks byte offset, handles truncation/rotation,
 * buffers incomplete trailing lines, and forwards parsed objects to `onRecord`.
 */
export function createJsonlFileTailer(
  filePath: string | undefined,
  onRecord: (record: Record<string, unknown>, broadcast: boolean) => void,
): JsonlFileTailer {
  let fileOffset = 0;
  let fileIdentity: string | null = null;
  let partialLine = "";

  const ingestLines = (text: string, broadcast: boolean): void => {
    const combined = partialLine + text;
    const lines = combined.split("\n");
    partialLine = lines.pop() ?? "";
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isPlainObject(parsed)) onRecord(parsed, broadcast);
      } catch {
        void 0;
      }
    }
  };

  const readRange = (
    targetPath: string,
    startOffset: number,
    endOffset: number,
    broadcast: boolean,
  ): void => {
    let fd: number | null = null;
    try {
      fd = openSync(targetPath, "r");
      let cursor = startOffset;
      const buf = Buffer.allocUnsafe(TAIL_READ_CHUNK_BYTES);
      while (cursor < endOffset) {
        const toRead = Math.min(TAIL_READ_CHUNK_BYTES, endOffset - cursor);
        const bytesRead = readSync(fd, buf, 0, toRead, cursor);
        if (bytesRead <= 0) break;
        cursor += bytesRead;
        ingestLines(buf.subarray(0, bytesRead).toString("utf8"), broadcast);
      }
      fileOffset = cursor;
    } catch {
      void 0;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          void 0;
        }
      }
    }
  };

  const poll = (broadcast: boolean): void => {
    if (!filePath || !existsSync(filePath)) return;
    let size = 0;
    let nextIdentity = "";
    try {
      const st = statSync(filePath, { bigint: true });
      size = Number(st.size);
      nextIdentity = `${st.dev}:${st.ino}`;
    } catch {
      return;
    }
    if (
      (fileIdentity !== null && fileIdentity !== nextIdentity) ||
      size < fileOffset
    ) {
      fileOffset = 0;
      partialLine = "";
    }
    fileIdentity = nextIdentity;
    if (size > fileOffset) {
      readRange(filePath, fileOffset, size, broadcast);
    }
  };

  return Object.freeze({ poll });
}
