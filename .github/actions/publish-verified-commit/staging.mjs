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
  const gitEnv = { ...process.env, ...GIT_SAFE_ENV };
  const skip = (rejectedReason = "") => ({
    ready: false,
    rejectedReason,
    hasExecutableModeChange: false,
    additions: [],
    deletions: [],
  });

  if (structuredOutputFile) {
    if (!fs.existsSync(structuredOutputFile)) {
      return skip("missing structured output file");
    }
    const data = JSON.parse(fs.readFileSync(structuredOutputFile, "utf8"));
    if (data.status === "fixed" && data.verification_passed !== true) {
      return skip(
        `unverified fix: structured output verification_passed=${JSON.stringify(data.verification_passed)}`,
      );
    }
    if (data.status !== "fixed") {
      return skip();
    }
  }

  if (patchFile) {
    if (!fs.existsSync(patchFile) || fs.statSync(patchFile).size === 0) {
      return skip();
    }
    const digestError = verifyExpectedPatchDigest(
      patchFile,
      expectedPatchSha256,
      requireExpectedPatchSha256,
    );
    if (digestError) {
      return skip(digestError);
    }
    const summaryRes = spawnSync("git", ["apply", "--summary", patchFile], {
      cwd,
      env: gitEnv,
      encoding: "utf8",
    });
    if (summaryRes.status !== 0) {
      return skip("patch failed git apply --summary");
    }
    if (new RegExp(`(^|[^0-9])${SYMLINK_MODE}([^0-9]|$)`, "u").test(summaryRes.stdout || "")) {
      return skip(`patch contains symlink mode ${SYMLINK_MODE}`);
    }
    const checkRes = spawnSync("git", ["apply", "--check", patchFile], {
      cwd,
      env: gitEnv,
      stdio: "ignore",
    });
    if (checkRes.status !== 0) {
      return skip("patch failed git apply --check");
    }
    execFileSync("git", ["apply", patchFile], { cwd, env: gitEnv, stdio: "inherit" });
    execFileSync("git", ["add", "-A"], { cwd, env: gitEnv, stdio: "inherit" });
  }

  if (stageDir && stageSubdir && fs.existsSync(stageDir)) {
    const targetDir = path.join(cwd, stageSubdir);
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of fs.readdirSync(stageDir)) {
      const src = path.join(stageDir, name);
      if (!fs.statSync(src).isFile()) continue;
      fs.copyFileSync(src, path.join(targetDir, name));
    }
    execFileSync("git", ["add", stageSubdir], { cwd, env: gitEnv, stdio: "inherit" });
  }

  const rawDiff = execFileSync("git", ["diff", "--cached", "--raw", "-z", "--no-renames"], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!rawDiff) return skip();

  const entries = parseGitRawCachedDiff(rawDiff);
  const validation = validateStagedEntries(entries, {
    enforceRestrictedPaths,
    disallowAgentInstructions,
  });
  if (!validation.ok) {
    resetWorkingTree(cwd);
    return skip(validation.reason.slice(0, 240));
  }
  const contentRejection = findContentRejection({ cwd, standardsDir });
  if (contentRejection) {
    resetWorkingTree(cwd);
    return skip(contentRejection);
  }

  const additions = [];
  const deletions = [];
  for (const entry of entries) {
    if (entry.status === "D") {
      deletions.push({ path: entry.path });
    } else {
      const contentBuf = execFileSync("git", ["show", `:0:${entry.path}`], {
        cwd,
        env: gitEnv,
        maxBuffer: 16 * 1024 * 1024,
      });
      additions.push({
        path: entry.path,
        contents: contentBuf.toString("base64"),
        mode: entry.newMode,
      });
    }
  }

  return {
    ready: true,
    rejectedReason: "",
    hasExecutableModeChange: validation.hasExecutableModeChange,
    additions,
    deletions,
  };
}
