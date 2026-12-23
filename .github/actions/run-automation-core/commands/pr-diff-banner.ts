/**
 * Git-backed full-blob verification of generated-banner synced plugin copies.
 */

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

function metadataMatches(
  canonical: CombinedDiffFile,
  copy: CombinedDiffFile,
): boolean {
  return (
    canonical.status === copy.status &&
    canonical.oldMode === copy.oldMode &&
    canonical.newMode === copy.newMode &&
    canonical.additions === copy.additions &&
    canonical.deletions === copy.deletions
  );
}

/**
 * Build a verified `copyPath -> canonicalPath` map by reading materialized Git
 * blobs and proving both old and new full file contents are 100% byte-identical
 * outside the leading `GENERATED from <canonicalPath>` banner.
 */
export function buildVerifiedBannerCopyMap(params: {
  readonly files: readonly CombinedDiffFile[];
  readonly patchesByPath: ReadonlyMap<string, string>;
  readonly cwd: string;
  readonly explicitMap?: unknown;
}): ReadonlyMap<string, string> {
  const verified = readExplicitVerifiedMap(params.explicitMap);
  const classified = deduplicateSyncedPluginCopies(
    params.files.map((f) => ({ ...f, ...classifyDiffFile(f) })),
  );
  const reviewable = classified.filter((f) => f.category === "reviewable");

  const canonicalByPath = new Map<string, CombinedDiffFile>();
  for (const entry of reviewable) {
    if (!entry.filename.startsWith("plugins/")) {
      canonicalByPath.set(entry.filename, entry);
    }
  }
  if (canonicalByPath.size === 0) return verified;
  const canonicals = [...canonicalByPath.values()];

  const readBlob = createGitBlobReader(params.cwd);
  for (const copy of reviewable) {
    if (!copy.filename.startsWith("plugins/") || verified.has(copy.filename)) {
      continue;
    }
    if (!params.patchesByPath.get(copy.filename)) continue;
    if (!canonicals.some((canonical) => metadataMatches(canonical, copy))) {
      continue;
    }
    const isAdded = ZERO_GIT_OID_RE.test(copy.oldBlob);
    const isDeleted = ZERO_GIT_OID_RE.test(copy.newBlob);
    if (isAdded && isDeleted) continue;

    const probeOid = isDeleted ? copy.oldBlob : copy.newBlob;
    const probeText = readBlob(probeOid);
    if (probeText === null) continue;

    const canonicalPath = extractGeneratedBannerSource(probeText);
    if (!canonicalPath) continue;

    const canonical = canonicalByPath.get(canonicalPath);
    if (!canonical || !params.patchesByPath.get(canonicalPath)) continue;
    if (!metadataMatches(canonical, copy)) continue;

    const canonicalAdded = ZERO_GIT_OID_RE.test(canonical.oldBlob);
    const canonicalDeleted = ZERO_GIT_OID_RE.test(canonical.newBlob);
    if (canonicalAdded !== isAdded || canonicalDeleted !== isDeleted) continue;

    const copyOldText = readBlob(copy.oldBlob);
    const copyNewText = readBlob(copy.newBlob);
    const canonicalOldText = readBlob(canonical.oldBlob);
    const canonicalNewText = readBlob(canonical.newBlob);
    if (
      copyOldText === null ||
      copyNewText === null ||
      canonicalOldText === null ||
      canonicalNewText === null
    ) {
      continue;
    }

    if (
      verifyBannerOnlyCopyPair({
        canonicalPath,
        copyPath: copy.filename,
        canonicalOldText,
        canonicalNewText,
        copyOldText,
        copyNewText,
        isAdded,
        isDeleted,
      })
    ) {
      verified.set(copy.filename, canonicalPath);
    }
  }

  return verified;
}
