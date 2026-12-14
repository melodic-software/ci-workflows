import { truncateUtf8ToBytes, utf8ByteLength } from "./utf8.ts";

const DEFAULT_ELISION_MAX_BYTES = 8192;
const DEFAULT_CONTEXT_BEFORE = 4;
const DEFAULT_CONTEXT_AFTER = 8;
const DEFAULT_TAIL_LINES = 20;
const ESCAPE_CHAR = 0x1b;
const BEL_CHAR = 0x07;

const GHA_TIMESTAMP_PREFIX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/;

const BOILERPLATE_PATTERNS: readonly RegExp[] = [
  /^Current runner version:/i,
  /^Operating System$/i,
  /^Runner Image/i,
  /^GITHUB_TOKEN Permissions/i,
  /^Secret source:/i,
  /^(?:Prepare|Preparing) workflow directory/i,
  /^(?:Prepare|Preparing) all required actions/i,
  /^Getting action download info/i,
  /^Download action repository/i,
  /^Complete job name:/i,
  /^Syncing repository:/i,
  /^Fetching the repository/i,
  /^Checking out the ref/i,
  /^Cache restored from key:/i,
  /^Cache hit for:/i,
  /^Cache not found for input keys:/i,
  /^Post job cleanup\.?$/i,
  /^Cleaning up orphan processes/i,
  /^added \d+ packages? in \d+/i,
  /^npm warn /i,
  /^mise .+ already installed/i,
  /^\[command\]/,
];

const ERROR_ANCHOR_PATTERNS: readonly RegExp[] = [
  /^##\[error\]/i,
  /\b(?:AssertionError|TypeError|SyntaxError|ReferenceError|RangeError)\b/,
  /\b(?:FATAL|PANIC)\b/,
  /^(?:ERROR|FAIL)\b/,
  /\bError:\s+/,
  /^Traceback \(most recent call last\):/,
  /^panic:\s+/,
  /\berror\[E\d+\]:/,
  /\berror TS\d+:/,
  /Process completed with exit code [1-9]\d*/,
  /\bexit(?:ed)? with (?:code|status) [1-9]\d*/i,
];

const STACK_FRAME_PATTERN = /^(?:\s+at\s+\S+|\s+File "[^"]+", line \d+)/;

const REDACTION_PATTERNS: readonly [RegExp, string][] = [
  [/\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\b(github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\b(sk-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED_API_KEY]"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}/gi, "$1[REDACTED_BEARER]"],
  [/(x-access-token:)[^\s@]+/gi, "$1[REDACTED_TOKEN]"],
];

export interface LogElisionOptions {
  readonly maxBytes?: number;
  readonly contextLinesBefore?: number;
  readonly contextLinesAfter?: number;
  readonly tailLines?: number;
  readonly stripRunnerGroups?: boolean;
}

export interface LogElisionResult {
  readonly text: string;
  readonly originalBytes: number;
  readonly elidedBytes: number;
  readonly originalLines: number;
  readonly keptLines: number;
  readonly removedBoilerplateLines: number;
  readonly collapsedDuplicateLines: number;
  readonly errorAnchorCount: number;
  readonly truncated: boolean;
}

function skipCsiSequence(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) {
      return index + 1;
    }
    index += 1;
  }
  return index;
}

function skipOscSequence(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code === BEL_CHAR) {
      return index + 1;
    }
    if (code === ESCAPE_CHAR && input[index + 1] === "\\") {
      return index + 2;
    }
    index += 1;
  }
  return index;
}

/** Strip ANSI CSI and OSC escape sequences without fragile regex control literals. */
export function stripAnsiEscapes(input: string): string {
  if (!input.includes("\u001b")) {
    return input;
  }
  let output = "";
  let index = 0;
  while (index < input.length) {
    if (input.charCodeAt(index) !== ESCAPE_CHAR) {
      output += input[index] ?? "";
      index += 1;
      continue;
    }
    const next = input[index + 1];
    if (next === "[") {
      index = skipCsiSequence(input, index + 2);
      continue;
    }
    if (next === "]") {
      index = skipOscSequence(input, index + 2);
      continue;
    }
    index += 2;
  }
  return output;
}

function redactInlineTokens(line: string): string {
  let current = line;
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    current = current.replace(pattern, replacement);
  }
  return current;
}

function normalizeLogLine(rawLine: string): string {
  const withoutAnsi = stripAnsiEscapes(rawLine).trimEnd();
  const withoutTimestamp = withoutAnsi.replace(GHA_TIMESTAMP_PREFIX, "");
  return redactInlineTokens(withoutTimestamp);
}

function isErrorAnchor(line: string): boolean {
  return ERROR_ANCHOR_PATTERNS.some((pattern) => pattern.test(line));
}

function isBoilerplateLine(line: string, stripGroups: boolean): boolean {
  if (
    stripGroups &&
    (/^##\[group\]/i.test(line) || /^##\[endgroup\]/i.test(line))
  ) {
    return true;
  }
  return BOILERPLATE_PATTERNS.some((pattern) => pattern.test(line));
}

function normalizeFilteredLines(
  rawLines: readonly string[],
  stripGroups: boolean,
): {
  readonly lines: readonly string[];
  readonly removedBoilerplate: number;
  readonly collapsedDuplicates: number;
} {
  const filtered: string[] = [];
  let removedBoilerplate = 0;
  let collapsedDuplicates = 0;
  let previousLine: string | undefined;
  let duplicateRunCount = 0;

  const flushDuplicates = () => {
    if (duplicateRunCount > 0) {
      filtered.push(`... [repeated ${duplicateRunCount} more times]`);
      duplicateRunCount = 0;
    }
  };

  for (const raw of rawLines) {
    const line = normalizeLogLine(raw);
    if (line.length === 0) {
      continue;
    }
    if (!isErrorAnchor(line) && isBoilerplateLine(line, stripGroups)) {
      removedBoilerplate += 1;
      continue;
    }
    if (line === previousLine) {
      duplicateRunCount += 1;
      collapsedDuplicates += 1;
      continue;
    }
    flushDuplicates();
    filtered.push(line);
    previousLine = line;
  }
  flushDuplicates();
  return { lines: filtered, removedBoilerplate, collapsedDuplicates };
}

function markKeptLineIndices(
  lines: readonly string[],
  options: {
    readonly contextBefore: number;
    readonly contextAfter: number;
    readonly tailLines: number;
  },
): { readonly kept: boolean[]; readonly errorAnchorCount: number } {
  const kept = new Array<boolean>(lines.length).fill(false);
  let errorAnchorCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!isErrorAnchor(line)) {
      continue;
    }
    errorAnchorCount += 1;
    const start = Math.max(0, i - options.contextBefore);
    let end = Math.min(lines.length - 1, i + options.contextAfter);
    while (
      end + 1 < lines.length &&
      STACK_FRAME_PATTERN.test(lines[end + 1] ?? "")
    ) {
      end += 1;
    }
    for (let cursor = start; cursor <= end; cursor += 1) {
      kept[cursor] = true;
    }
  }

  const tailStart = Math.max(0, lines.length - options.tailLines);
  for (let cursor = tailStart; cursor < lines.length; cursor += 1) {
    kept[cursor] = true;
  }

  return { kept, errorAnchorCount };
}

function assembleKeptWindows(
  lines: readonly string[],
  kept: readonly boolean[],
): { readonly outputLines: readonly string[]; readonly keptCount: number } {
  const outputLines: string[] = [];
  let keptCount = 0;
  let skippedSpan = 0;

  for (let i = 0; i < lines.length; i += 1) {
    if (kept[i] ?? false) {
      if (skippedSpan > 0) {
        outputLines.push(`... [${skippedSpan} log lines elided] ...`);
        skippedSpan = 0;
      }
      outputLines.push(lines[i] ?? "");
      keptCount += 1;
    } else {
      skippedSpan += 1;
    }
  }
  if (skippedSpan > 0) {
    outputLines.push(`... [${skippedSpan} log lines elided] ...`);
  }
  return { outputLines, keptCount };
}

/**
 * Deterministically elide verbose CI logs prior to LLM prompting by removing
 * ANSI sequences, timestamps, setup boilerplate, and repeated noise while
 * keeping failure anchors, stack traces, and log tails within a byte budget.
 */
export function elideCiLog(
  rawLog: string,
  options: LogElisionOptions = {},
): LogElisionResult {
  const maxBytes = Math.max(
    1,
    Math.trunc(options.maxBytes ?? DEFAULT_ELISION_MAX_BYTES),
  );
  const contextBefore = Math.max(
    0,
    Math.trunc(options.contextLinesBefore ?? DEFAULT_CONTEXT_BEFORE),
  );
  const contextAfter = Math.max(
    0,
    Math.trunc(options.contextLinesAfter ?? DEFAULT_CONTEXT_AFTER),
  );
  const tailLines = Math.max(
    0,
    Math.trunc(options.tailLines ?? DEFAULT_TAIL_LINES),
  );
  const stripGroups = options.stripRunnerGroups ?? true;

  const originalBytes = utf8ByteLength(rawLog);
  const rawLines = rawLog.split(/\r?\n/);
  const { lines, removedBoilerplate, collapsedDuplicates } =
    normalizeFilteredLines(rawLines, stripGroups);
  const { kept, errorAnchorCount } = markKeptLineIndices(lines, {
    contextBefore,
    contextAfter,
    tailLines,
  });

  const { outputLines, keptCount } = assembleKeptWindows(lines, kept);
  const joined = outputLines.join("\n");
  const joinedBytes = utf8ByteLength(joined);
  const truncated = joinedBytes > maxBytes;
  const text = truncated ? truncateUtf8ToBytes(joined, maxBytes) : joined;

  return {
    text,
    originalBytes,
    elidedBytes: utf8ByteLength(text),
    originalLines: rawLines.length,
    keptLines: keptCount,
    removedBoilerplateLines: removedBoilerplate,
    collapsedDuplicateLines: collapsedDuplicates,
    errorAnchorCount,
    truncated,
  };
}
