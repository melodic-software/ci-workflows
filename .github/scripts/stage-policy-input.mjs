import fs from "node:fs";
import path from "node:path";

import {
  evaluateBlastRadius,
  isPolicyControlOrIacPath,
  parseUnifiedDiffHunksStrict,
} from "#automation-core/capabilities/merge-risk-policy";

import { attachWorkflowDocuments, readRepositoryFacts } from "./stage-pr-policy-repository.mjs";

const POLICY_INPUT_FILE_NAME = "policy-input.json";

function readJsonStrict(file) {
  if (!file || !fs.existsSync(file)) return { ok: false, data: null };
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data)
      ? { ok: true, data }
      : { ok: false, data: null };
  } catch {
    return { ok: false, data: null };
  }
}

function normalizePolicyFiles(rawFiles) {
  const files = [];
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object" || typeof entry.filename !== "string") continue;
    const filename = entry.filename.trim();
    if (!filename) continue;
    files.push({
      filename,
      ...(typeof entry.oldFilename === "string" && entry.oldFilename.trim() !== ""
        ? { oldFilename: entry.oldFilename.trim() }
        : {}),
      ...(typeof entry.previousFilename === "string" && entry.previousFilename.trim() !== ""
        ? { previousFilename: entry.previousFilename.trim() }
        : {}),
      ...(typeof entry.status === "string" && entry.status.trim() !== ""
        ? { status: entry.status.trim() }
        : {}),
    });
  }
  return files;
}

function collectKnownPaths(rawFiles) {
  const known = new Set();
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object") continue;
    for (const key of ["filename", "oldFilename", "previousFilename"]) {
      if (typeof entry[key] === "string" && entry[key].trim() !== "") {
        known.add(entry[key].trim());
      }
    }
  }
  return known;
}

function requiresPolicyHunk(entry) {
  const candidates = [entry.filename, entry.oldFilename, entry.previousFilename].filter(
    (value) => typeof value === "string" && value.trim() !== "",
  );
  if (candidates.some((filePath) => isPolicyControlOrIacPath(filePath))) return true;
  return (
    evaluateBlastRadius({
      files: [
        {
          filename: entry.filename,
          oldFilename: entry.oldFilename,
          previousFilename: entry.previousFilename,
          status: entry.status,
        },
      ],
    }).radius !== "reversible-local"
  );
}

function isUnchangedPureRenameOrCopy(entry, additions, deletions) {
  if (entry.isBinary || entry.isSubmodule) return false;
  if (additions > 0 || deletions > 0) return false;
  if (isPolicyControlOrIacPath(entry.filename)) return false;
  return /^[RC]100$/iu.test(String(entry.status || "").trim());
}

function entryNeedsParsedHunk(entry) {
  const additions = Number(entry.additions || 0);
  const deletions = Number(entry.deletions || 0);
  if (isUnchangedPureRenameOrCopy(entry, additions, deletions)) return false;
  if (entry.isBinary || entry.isSubmodule) return true;
  if (additions > 0 || deletions > 0) return true;
  return /^[AMT]/iu.test(String(entry.status || "").trim());
}

function entryHasParsedHunk(entry, hunkFiles) {
  if (hunkFiles.has(entry.filename)) return true;
  if (typeof entry.oldFilename === "string" && hunkFiles.has(entry.oldFilename)) return true;
  return typeof entry.previousFilename === "string" && hunkFiles.has(entry.previousFilename);
}

function hasMissingPolicyFileHunk(rawFiles, parsedHunks) {
  const hunkFiles = new Set(parsedHunks.map((hunk) => hunk.filename));
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object" || typeof entry.filename !== "string") continue;
    if (!requiresPolicyHunk(entry)) continue;
    if (!entryNeedsParsedHunk(entry)) continue;
    if (!entryHasParsedHunk(entry, hunkFiles)) return true;
  }
  return false;
}

function resolvePolicyHunks(patchFile, rawFiles) {
  if (!patchFile || !fs.existsSync(patchFile)) return undefined;
  const patchText = fs.readFileSync(patchFile, "utf8");
  const parsed = parseUnifiedDiffHunksStrict(patchText);
  if (!parsed.ok) return undefined;
  if (patchText.trim() !== "" && parsed.hunks.length === 0) return undefined;
  const knownPaths = collectKnownPaths(rawFiles);
  if (parsed.hunks.some((hunk) => !knownPaths.has(hunk.filename))) return undefined;
  if (hasMissingPolicyFileHunk(rawFiles, parsed.hunks)) return undefined;
  return parsed.hunks;
}

function buildStagedActor(meta, env, commitsTruncated) {
  const isSameRepo =
    typeof meta.isSameRepo === "boolean" ? meta.isSameRepo : env.IS_SAME_REPO === "true";
  return {
    isSameRepo,
    ...(typeof meta.authorLogin === "string" && meta.authorLogin !== ""
      ? { authorLogin: meta.authorLogin }
      : {}),
    ...(typeof meta.authorId === "number" ? { authorId: meta.authorId } : {}),
    ...(typeof meta.authorIsBot === "boolean" ? { authorIsBot: meta.authorIsBot } : {}),
    ...(typeof meta.authorAssociation === "string" && meta.authorAssociation !== ""
      ? { authorAssociation: meta.authorAssociation }
      : {}),
    ...(Array.isArray(meta.commits) ? { commits: meta.commits } : {}),
    ...(commitsTruncated ? { commitsTruncated: true } : {}),
  };
}

export function stagePolicyInputFile(env, trustedBaseSha = "") {
  if (!env.CONTEXT_DIR) return;
  const metaRes = readJsonStrict(env.META_FILE);
  const riskRes = readJsonStrict(env.RISK_FILE);
  const meta = metaRes.ok ? metaRes.data : {};
  const riskInput = riskRes.ok ? riskRes.data : {};
  const hasValidRiskFiles = riskRes.ok && Array.isArray(riskInput.files);
  const rawFiles = hasValidRiskFiles ? riskInput.files : [];
  const metadataMissing = !metaRes.ok || !hasValidRiskFiles;
  const hunks = metadataMissing ? undefined : resolvePolicyHunks(env.PATCH_FILE, rawFiles);
  const repository = readRepositoryFacts(env, trustedBaseSha);
  const commitsTruncated = Boolean(meta.commitsTruncated || riskInput.commitsTruncated);

  const mergeRiskEnabled =
    typeof riskInput.mergeRiskEnabled === "boolean" ? riskInput.mergeRiskEnabled : true;

  const payload = {
    actor: buildStagedActor(meta, env, commitsTruncated),
    files: normalizePolicyFiles(rawFiles),
    ...(hunks === undefined ? {} : { hunks: attachWorkflowDocuments(env, trustedBaseSha, hunks) }),
    ...(repository === undefined ? {} : { repository }),
    mergeRiskEnabled,
    filesTruncated: metadataMissing || Boolean(riskInput.filesTruncated),
    commitsTruncated,
  };

  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, POLICY_INPUT_FILE_NAME),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
}

/**
 * Read back whether GitHub cut the staged file or commit list short. A missing or malformed file or
 * flag counts as truncated, because nothing then proves that the lists are whole.
 */
export function readStagedTruncationFlags(contextDir) {
  const staged = contextDir
    ? readJsonStrict(path.join(contextDir, POLICY_INPUT_FILE_NAME)).data
    : null;
  const isTruncated = (flag) => (typeof flag === "boolean" ? flag : true);
  return Object.freeze({
    filesTruncated: isTruncated(staged?.filesTruncated),
    commitsTruncated: isTruncated(staged?.commitsTruncated),
  });
}
