import fs from "node:fs";
import path from "node:path";

import { evaluateBlastRadius } from "../../packages/automation-core/src/capabilities/merge-risk-policy/blast-radius.ts";
import { isPolicyControlOrIacPath } from "../../packages/automation-core/src/capabilities/merge-risk-policy/change-direction.ts";
import { parseUnifiedDiffHunks } from "../../packages/automation-core/src/capabilities/merge-risk-policy/diff-hunks.ts";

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

function entryHasParsedHunk(entry, hunkFiles) {
  if (hunkFiles.has(entry.filename)) return true;
  if (typeof entry.oldFilename === "string" && hunkFiles.has(entry.oldFilename)) return true;
  return typeof entry.previousFilename === "string" && hunkFiles.has(entry.previousFilename);
}

function hasMissingPolicyFileHunk(rawFiles, parsedHunks) {
  const hunkFiles = new Set(parsedHunks.map((hunk) => hunk.filename));
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object" || typeof entry.filename !== "string") continue;
    const additions = Number(entry.additions || 0);
    const deletions = Number(entry.deletions || 0);
    if (additions <= 0 && deletions <= 0) continue;
    if (!requiresPolicyHunk(entry)) continue;
    if (!entryHasParsedHunk(entry, hunkFiles)) return true;
  }
  return false;
}

function resolvePolicyHunks(patchFile, rawFiles) {
  if (!patchFile || !fs.existsSync(patchFile)) return undefined;
  const patchText = fs.readFileSync(patchFile, "utf8");
  const parsed = parseUnifiedDiffHunks(patchText);
  if (patchText.trim() !== "" && parsed.length === 0) return undefined;
  if (hasMissingPolicyFileHunk(rawFiles, parsed)) return undefined;
  return parsed;
}

function buildStagedActor(meta, env) {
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
  };
}

export function stagePolicyInputFile(env) {
  if (!env.CONTEXT_DIR) return;
  const metaRes = readJsonStrict(env.META_FILE);
  const riskRes = readJsonStrict(env.RISK_FILE);
  const meta = metaRes.ok ? metaRes.data : {};
  const riskInput = riskRes.ok ? riskRes.data : {};
  const hasValidRiskFiles = riskRes.ok && Array.isArray(riskInput.files);
  const rawFiles = hasValidRiskFiles ? riskInput.files : [];
  const metadataMissing = !metaRes.ok || !hasValidRiskFiles;
  const hunks = metadataMissing ? undefined : resolvePolicyHunks(env.PATCH_FILE, rawFiles);

  const payload = {
    actor: buildStagedActor(meta, env),
    files: normalizePolicyFiles(rawFiles),
    ...(hunks === undefined ? {} : { hunks }),
    filesTruncated: metadataMissing || Boolean(riskInput.filesTruncated),
    commitsTruncated: Boolean(meta.commitsTruncated || riskInput.commitsTruncated),
  };

  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "policy-input.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
}
