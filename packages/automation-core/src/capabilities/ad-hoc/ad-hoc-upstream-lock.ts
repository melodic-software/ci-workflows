import { compareCodeUnits, isPlainObject } from "#shared/kernel/index.ts";
import { stripBiDiControlChars } from "#shared/presentation/index.ts";

export const UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION = 1 as const;
export const UPSTREAM_PROMPT_LOCK_FILENAME = "upstream.lock.json";
export const UPSTREAM_PROMPTS_REPOSITORY = "melodic-software/agent-prompts";
export const MAX_UPSTREAM_PROMPT_BYTES = 131_072;

export interface UpstreamPromptCatalogEntry {
  readonly fileName: string;
  readonly sourcePath: string;
}

const catalogEntry = (task: string): UpstreamPromptCatalogEntry =>
  Object.freeze({ fileName: `${task}.md`, sourcePath: `tasks/${task}/prompt.md` });

export const UPSTREAM_PROMPTS = Object.freeze({
  ablateAgentText: catalogEntry("ablate-agent-text"),
  encodeRecurringMistakes: catalogEntry("encode-recurring-mistakes"),
  hillclimbMetric: catalogEntry("hillclimb-metric"),
  simplifyRepository: catalogEntry("simplify-repository"),
  vetBenchmarkClaim: catalogEntry("vet-benchmark-claim"),
});

export const UPSTREAM_PROMPT_CATALOG = Object.freeze(Object.values(UPSTREAM_PROMPTS));

const CATALOG_BY_FILE: ReadonlyMap<string, UpstreamPromptCatalogEntry> = new Map(
  UPSTREAM_PROMPT_CATALOG.map((entry) => [entry.fileName, entry]),
);

export interface UpstreamPromptLockFileEntry {
  readonly sourcePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface UpstreamPromptLock {
  readonly schemaVersion: 1;
  readonly sourceRepository: string;
  readonly sourceCommit: string;
  readonly files: Readonly<Record<string, UpstreamPromptLockFileEntry>>;
}

export interface UpstreamPromptSnapshot {
  readonly fileName: string;
  readonly content: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface UpstreamPromptVerificationOptions {
  readonly strictAllFiles?: boolean | undefined;
  readonly requiredFiles?: readonly string[] | undefined;
}

export interface UpstreamPromptVerificationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

const REPOSITORY_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;
const DIGEST_SHA256_RE = /^[0-9a-f]{64}$/u;
const SAFE_SNAPSHOT_FILENAME_RE = /^[a-z0-9][a-z0-9-]*\.md$/u;
const SAFE_SOURCE_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.md$/u;
const ALLOWED_LOCK_KEYS = new Set(["schemaVersion", "sourceRepository", "sourceCommit", "files"]);
const ALLOWED_ENTRY_KEYS = new Set(["sourcePath", "sha256", "bytes"]);

export function isUpstreamPromptCommit(value: unknown): value is string {
  return typeof value === "string" && COMMIT_SHA_RE.test(value);
}

function hasForbiddenBiDi(text: string): boolean {
  return stripBiDiControlChars(text) !== text;
}

function isSafeSegmentedToken(value: string, pattern: RegExp): boolean {
  if (!pattern.test(value) || hasForbiddenBiDi(value)) return false;
  return !value.split("/").some((segment) => segment === "." || segment === "..");
}

function assertExactKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const unexpected = Object.keys(record)
    .filter((key) => !allowed.has(key))
    .sort(compareCodeUnits);
  if (unexpected.length > 0) {
    throw new Error(`${label} contains unexpected key(s): ${unexpected.join(", ")}`);
  }
}

function parseLockFileEntry(fileName: string, rawEntry: unknown): UpstreamPromptLockFileEntry {
  if (!SAFE_SNAPSHOT_FILENAME_RE.test(fileName) || hasForbiddenBiDi(fileName)) {
    throw new Error(`Invalid upstream prompt lock filename "${fileName}"`);
  }
  if (!isPlainObject(rawEntry)) {
    throw new Error(`Lock entry "${fileName}" must be a JSON object`);
  }
  assertExactKeys(rawEntry, ALLOWED_ENTRY_KEYS, `Lock entry "${fileName}"`);
  const { sourcePath, sha256, bytes } = rawEntry;
  if (typeof sourcePath !== "string" || !isSafeSegmentedToken(sourcePath, SAFE_SOURCE_PATH_RE)) {
    throw new Error(`Lock entry "${fileName}" has invalid sourcePath`);
  }
  if (typeof sha256 !== "string" || !DIGEST_SHA256_RE.test(sha256)) {
    throw new Error(`Lock entry "${fileName}" sha256 must be a 64-character lowercase hex digest`);
  }
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(`Lock entry "${fileName}" bytes must be a positive integer`);
  }
  return Object.freeze({ sourcePath, sha256, bytes });
}

function parseRawLockObject(rawJson: string): Record<string, unknown> {
  if (typeof rawJson !== "string" || rawJson.trim() === "") {
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} is empty`);
  }
  if (hasForbiddenBiDi(rawJson)) {
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} contains forbidden BiDi/invisible Unicode`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} is invalid JSON (${message})`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} must be a JSON object`);
  }
  assertExactKeys(parsed, ALLOWED_LOCK_KEYS, UPSTREAM_PROMPT_LOCK_FILENAME);
  return parsed;
}

function parseSortedLockFiles(
  rawFiles: unknown,
): Readonly<Record<string, UpstreamPromptLockFileEntry>> {
  if (!isPlainObject(rawFiles)) {
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} files must be a JSON object`);
  }
  const rawKeys = Object.keys(rawFiles);
  if (rawKeys.length === 0) {
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} files must not be empty`);
  }
  const sortedKeys = [...rawKeys].sort(compareCodeUnits);
  if (rawKeys.some((key, index) => key !== sortedKeys[index])) {
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} files keys must be sorted lexicographically`);
  }
  const files: Record<string, UpstreamPromptLockFileEntry> = {};
  for (const fileName of sortedKeys) {
    files[fileName] = parseLockFileEntry(fileName, rawFiles[fileName]);
  }
  return Object.freeze(files);
}

export function parseUpstreamPromptLock(rawJson: string): UpstreamPromptLock {
  const parsed = parseRawLockObject(rawJson);
  if (parsed.schemaVersion !== UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION) {
    throw new Error(
      `${UPSTREAM_PROMPT_LOCK_FILENAME} schemaVersion must be ${UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION}`,
    );
  }
  if (
    typeof parsed.sourceRepository !== "string" ||
    !isSafeSegmentedToken(parsed.sourceRepository, REPOSITORY_SLUG_RE)
  ) {
    throw new Error(`${UPSTREAM_PROMPT_LOCK_FILENAME} sourceRepository must be a valid owner/repo`);
  }
  if (!isUpstreamPromptCommit(parsed.sourceCommit)) {
    throw new Error(
      `${UPSTREAM_PROMPT_LOCK_FILENAME} sourceCommit must be a 40-character lowercase hex SHA`,
    );
  }
  return Object.freeze({
    schemaVersion: UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION,
    sourceRepository: parsed.sourceRepository,
    sourceCommit: parsed.sourceCommit,
    files: parseSortedLockFiles(parsed.files),
  });
}

function indexSnapshots(
  snapshots: readonly UpstreamPromptSnapshot[],
  errors: string[],
): ReadonlyMap<string, UpstreamPromptSnapshot> {
  const byName = new Map<string, UpstreamPromptSnapshot>();
  for (const snapshot of snapshots) {
    if (!SAFE_SNAPSHOT_FILENAME_RE.test(snapshot.fileName) || hasForbiddenBiDi(snapshot.fileName)) {
      errors.push(`Invalid snapshot filename "${snapshot.fileName}"`);
      continue;
    }
    if (byName.has(snapshot.fileName)) {
      errors.push(`Duplicate prompt snapshot provided for "${snapshot.fileName}"`);
      continue;
    }
    byName.set(snapshot.fileName, snapshot);
  }
  return byName;
}

function verifySingleSnapshot(
  fileName: string,
  lock: UpstreamPromptLock,
  snapshotMap: ReadonlyMap<string, UpstreamPromptSnapshot>,
  errors: string[],
): void {
  const entry = Object.hasOwn(lock.files, fileName) ? lock.files[fileName] : undefined;
  if (!entry) {
    errors.push(`Prompt file "${fileName}" is not pinned in ${UPSTREAM_PROMPT_LOCK_FILENAME}`);
    return;
  }
  const catalogItem = CATALOG_BY_FILE.get(fileName);
  if (!catalogItem) {
    errors.push(`Lockfile entry "${fileName}" is not declared in UPSTREAM_PROMPT_CATALOG`);
  } else if (entry.sourcePath !== catalogItem.sourcePath) {
    errors.push(
      `${UPSTREAM_PROMPT_LOCK_FILENAME} sourcePath mismatch for "${fileName}": expected "${catalogItem.sourcePath}", got "${entry.sourcePath}"`,
    );
  }
  const snapshot = snapshotMap.get(fileName);
  if (!snapshot) {
    errors.push(`Missing upstream prompt snapshot "${fileName}"`);
    return;
  }
  if (typeof snapshot.content !== "string" || snapshot.content.trim() === "") {
    errors.push(`Upstream prompt snapshot "${fileName}" is empty`);
  } else if (hasForbiddenBiDi(snapshot.content)) {
    errors.push(`Upstream prompt snapshot "${fileName}" contains forbidden BiDi/invisible Unicode`);
  }
  if (
    !Number.isSafeInteger(snapshot.bytes) ||
    snapshot.bytes <= 0 ||
    snapshot.bytes > MAX_UPSTREAM_PROMPT_BYTES ||
    snapshot.bytes !== entry.bytes
  ) {
    errors.push(
      `Byte-length mismatch for "${fileName}": expected ${entry.bytes}, got ${snapshot.bytes}`,
    );
  }
  if (!DIGEST_SHA256_RE.test(snapshot.sha256) || snapshot.sha256 !== entry.sha256) {
    errors.push(
      `SHA-256 mismatch for "${fileName}": expected ${entry.sha256}, got ${snapshot.sha256}`,
    );
  }
}

export function verifyUpstreamPromptSnapshots(
  lock: UpstreamPromptLock,
  snapshots: readonly UpstreamPromptSnapshot[],
  options: UpstreamPromptVerificationOptions = {},
): UpstreamPromptVerificationResult {
  const errors: string[] = [];
  if (lock.sourceRepository !== UPSTREAM_PROMPTS_REPOSITORY) {
    errors.push(
      `${UPSTREAM_PROMPT_LOCK_FILENAME} sourceRepository must equal "${UPSTREAM_PROMPTS_REPOSITORY}" (got "${lock.sourceRepository}")`,
    );
  }
  const strictAllFiles = options.strictAllFiles ?? false;
  const snapshotMap = indexSnapshots(snapshots, errors);

  if (strictAllFiles) {
    for (const fileName of [...snapshotMap.keys()].sort(compareCodeUnits)) {
      if (!Object.hasOwn(lock.files, fileName)) {
        errors.push(`Unexpected extra prompt snapshot "${fileName}" not listed in lockfile`);
      }
    }
  }

  const targetFiles = new Set<string>(options.requiredFiles ?? Object.keys(lock.files));
  if (strictAllFiles) {
    for (const fileName of Object.keys(lock.files)) targetFiles.add(fileName);
    for (const entry of UPSTREAM_PROMPT_CATALOG) targetFiles.add(entry.fileName);
  }
  for (const fileName of [...targetFiles].sort(compareCodeUnits)) {
    verifySingleSnapshot(fileName, lock, snapshotMap, errors);
  }

  return Object.freeze({
    ok: errors.length === 0,
    errors: Object.freeze(errors),
  });
}
