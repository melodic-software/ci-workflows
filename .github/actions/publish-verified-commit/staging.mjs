import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  parseGitRawCachedDiff,
  SYMLINK_MODE,
  validateStagedEntries,
} from "#automation-core/code-hosting";

import { findContentRejection } from "./content-scan.mjs";

const GIT_SAFE_ENV = Object.freeze({ GIT_NO_REPLACE_OBJECTS: "1" });
const SHA256_RE = /^[0-9a-f]{64}$/u;

function resetWorkingTree(cwd) {
  const env = { ...process.env, ...GIT_SAFE_ENV };
  spawnSync("git", ["reset", "--hard", "HEAD"], { cwd, env, stdio: "ignore" });
  spawnSync("git", ["clean", "-fd"], { cwd, env, stdio: "ignore" });
}

function verifyExpectedPatchDigest(
  patchFile,
  expectedPatchSha256,
  requireExpectedPatchSha256 = false,
) {
  const expected = String(expectedPatchSha256 || "")
    .trim()
    .toLowerCase();
  if (expected === "") {
    return requireExpectedPatchSha256 ? "missing expected-patch-sha256 digest" : "";
  }
  if (!SHA256_RE.test(expected)) {
    return "invalid expected-patch-sha256 digest";
  }
  const actual = crypto.createHash("sha256").update(fs.readFileSync(patchFile)).digest("hex");
  return actual === expected
    ? ""
    : `patch digest mismatch (expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)})`;
}

function createGit(cwd) {
  const options = { cwd, env: { ...process.env, ...GIT_SAFE_ENV } };
  return {
    run: (...args) => execFileSync("git", args, { ...options, stdio: "inherit" }),
    read: (args, encoding) =>
      execFileSync("git", args, { ...options, encoding, maxBuffer: 16 * 1024 * 1024 }),
    try: (args, how) => spawnSync("git", args, { ...options, ...how }),
  };
}

// Invariant: a refusal without a reason is an empty string, no refusal is undefined.
function refuseStructuredOutput(file) {
  if (!fs.existsSync(file)) return "missing structured output file";
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (data.status !== "fixed") return "";
  return data.verification_passed === true
    ? undefined
    : `unverified fix: structured output verification_passed=${JSON.stringify(data.verification_passed)}`;
}

function refusePatch(git, patchFile, expectedSha256, requireSha256) {
  if (!fs.existsSync(patchFile) || fs.statSync(patchFile).size === 0) return "";
  const digestError = verifyExpectedPatchDigest(patchFile, expectedSha256, requireSha256);
  if (digestError) return digestError;
  const summary = git.try(["apply", "--summary", patchFile], { encoding: "utf8" });
  if (summary.status !== 0) return "patch failed git apply --summary";
  if (new RegExp(`(^|[^0-9])${SYMLINK_MODE}([^0-9]|$)`, "u").test(summary.stdout || "")) {
    return `patch contains symlink mode ${SYMLINK_MODE}`;
  }
  const check = git.try(["apply", "--check", patchFile], { stdio: "ignore" });
  return check.status === 0 ? undefined : "patch failed git apply --check";
}

function stageFiles(git, stageDir, targetDir, stageSubdir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of fs.readdirSync(stageDir)) {
    const src = path.join(stageDir, name);
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(targetDir, name));
  }
  git.run("add", stageSubdir);
}

function readFileChanges(git, entries) {
  const isDeleted = ({ status }) => status === "D";
  return {
    additions: entries
      .filter((entry) => !isDeleted(entry))
      .map((entry) => ({
        path: entry.path,
        contents: git.read(["show", `:0:${entry.path}`]).toString("base64"),
        mode: entry.newMode,
      })),
    deletions: entries.filter(isDeleted).map((entry) => ({ path: entry.path })),
  };
}

export function prepareStagedChanges({
  cwd,
  structuredOutputFile,
  patchFile,
  expectedPatchSha256 = "",
  requireExpectedPatchSha256 = false,
  stageDir,
  stageSubdir,
  enforceRestrictedPaths,
  disallowAgentInstructions = false,
  standardsDir,
}) {
  const git = createGit(cwd);
  const skip = (rejectedReason) => ({
    ready: false,
    rejectedReason,
    hasExecutableModeChange: false,
    additions: [],
    deletions: [],
  });

  const refusal =
    (structuredOutputFile ? refuseStructuredOutput(structuredOutputFile) : undefined) ??
    (patchFile
      ? refusePatch(git, patchFile, expectedPatchSha256, requireExpectedPatchSha256)
      : undefined);
  if (refusal !== undefined) return skip(refusal);
  if (patchFile) {
    git.run("apply", patchFile);
    git.run("add", "-A");
  }
  if (stageDir && stageSubdir && fs.existsSync(stageDir)) {
    stageFiles(git, stageDir, path.join(cwd, stageSubdir), stageSubdir);
  }

  const rawDiff = git.read(["diff", "--cached", "--raw", "-z", "--no-renames"], "utf8");
  if (!rawDiff) return skip("");
  const entries = parseGitRawCachedDiff(rawDiff);
  const validation = validateStagedEntries(entries, {
    enforceRestrictedPaths,
    disallowAgentInstructions,
  });
  const rejection = validation.ok
    ? findContentRejection({ cwd, standardsDir })
    : validation.reason.slice(0, 240);
  if (!validation.ok || rejection) {
    resetWorkingTree(cwd);
    return skip(rejection);
  }
  return {
    ready: true,
    rejectedReason: "",
    hasExecutableModeChange: validation.hasExecutableModeChange,
    ...readFileChanges(git, entries),
  };
}
