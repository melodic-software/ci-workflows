import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";

import {
  type CombinedDiffFile,
  classifyDiffFile,
  deduplicateSyncedPluginCopies,
  extractGeneratedBannerSource,
  verifyBannerOnlyCopyPair,
} from "#automation-core";

const FULL_GIT_OID_RE = /^[0-9a-f]{40,64}$/u;
const ZERO_GIT_OID_RE = /^0+$/u;
const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 5_000;

function readExplicitVerifiedMap(raw: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return map;
  }
  for (const [copyPath, canonicalPath] of Object.entries(
    raw as Readonly<Record<string, unknown>>,
  )) {
    if (
      typeof canonicalPath === "string" &&
      copyPath.startsWith("plugins/") &&
      canonicalPath !== "" &&
      !canonicalPath.startsWith("plugins/")
    ) {
      map.set(copyPath, canonicalPath);
    }
  }
  return map;
}

function createGitBlobReader(cwd: string): (oid: string) => string | null {
  const cache = new Map<string, string | null>();
  return (oid: string): string | null => {
    if (ZERO_GIT_OID_RE.test(oid)) return "";
    if (!FULL_GIT_OID_RE.test(oid)) return null;
    if (cache.has(oid)) return cache.get(oid) ?? null;
    try {
      const bytes = execFileSync("git", ["cat-file", "-p", oid], {
        cwd,
        maxBuffer: MAX_BLOB_BYTES,
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      const content = isUtf8(bytes) ? bytes.toString("utf8") : null;
      cache.set(oid, content);
      return content;
    } catch {
      cache.set(oid, null);
      return null;
    }
  };
}

function metadataMatches(canonical: CombinedDiffFile, copy: CombinedDiffFile): boolean {
  return (
    canonical.status === copy.status &&
    canonical.oldMode === copy.oldMode &&
    canonical.newMode === copy.newMode &&
    canonical.additions === copy.additions &&
    canonical.deletions === copy.deletions
  );
}

function readChangeKind(file: CombinedDiffFile) {
  return {
    isAdded: ZERO_GIT_OID_RE.test(file.oldBlob),
    isDeleted: ZERO_GIT_OID_RE.test(file.newBlob),
  };
}

function findBannerCanonical(
  copy: CombinedDiffFile,
  canonicalByPath: ReadonlyMap<string, CombinedDiffFile>,
  readBlob: (oid: string) => string | null,
): CombinedDiffFile | undefined {
  const { isAdded, isDeleted } = readChangeKind(copy);
  if (isAdded && isDeleted) return undefined;
  const text = readBlob(isDeleted ? copy.oldBlob : copy.newBlob);
  const canonical = canonicalByPath.get(extractGeneratedBannerSource(text ?? "") ?? "");
  if (canonical === undefined || !metadataMatches(canonical, copy)) return undefined;
  const kind = readChangeKind(canonical);
  return kind.isAdded === isAdded && kind.isDeleted === isDeleted ? canonical : undefined;
}

function isBannerOnlyCopy(
  copy: CombinedDiffFile,
  canonical: CombinedDiffFile,
  readBlob: (oid: string) => string | null,
): boolean {
  const copyOldText = readBlob(copy.oldBlob);
  const copyNewText = readBlob(copy.newBlob);
  const canonicalOldText = readBlob(canonical.oldBlob);
  const canonicalNewText = readBlob(canonical.newBlob);
  return (
    copyOldText !== null &&
    copyNewText !== null &&
    canonicalOldText !== null &&
    canonicalNewText !== null &&
    verifyBannerOnlyCopyPair({
      canonicalPath: canonical.filename,
      copyPath: copy.filename,
      canonicalOldText,
      canonicalNewText,
      copyOldText,
      copyNewText,
      ...readChangeKind(copy),
    })
  );
}

export function buildVerifiedBannerCopyMap(params: {
  readonly files: readonly CombinedDiffFile[];
  readonly patchesByPath: ReadonlyMap<string, string>;
  readonly cwd: string;
  readonly explicitMap?: unknown;
}): ReadonlyMap<string, string> {
  const verified = readExplicitVerifiedMap(params.explicitMap);
  const reviewable = deduplicateSyncedPluginCopies(
    params.files.map((f) => ({ ...f, ...classifyDiffFile(f) })),
  ).filter((f) => f.category === "reviewable" && params.patchesByPath.get(f.filename));

  const isCopyPath = (file: CombinedDiffFile) => file.filename.startsWith("plugins/");
  const canonicals = reviewable.filter((file) => !isCopyPath(file));
  const canonicalByPath = new Map(canonicals.map((file) => [file.filename, file]));
  const copies = reviewable.filter(
    (file) =>
      isCopyPath(file) &&
      !verified.has(file.filename) &&
      canonicals.some((canonical) => metadataMatches(canonical, file)),
  );

  const readBlob = createGitBlobReader(params.cwd);
  for (const copy of copies) {
    const canonical = findBannerCanonical(copy, canonicalByPath, readBlob);
    if (canonical !== undefined && isBannerOnlyCopy(copy, canonical, readBlob)) {
      verified.set(copy.filename, canonical.filename);
    }
  }
  return verified;
}
