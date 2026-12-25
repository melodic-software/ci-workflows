import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  parseGitRawCachedDiff,
  SYMLINK_MODE,
  validateStagedEntries,
} from "#automation-core/code-hosting";

import { findContentRejection } from "./content-scan.mjs";
import { findPrePushGateRejection } from "./pre-push-gate.mjs";

function resetWorkingTree(cwd) {
  spawnSync("git", ["reset", "--hard", "HEAD"], { cwd, stdio: "ignore" });
  spawnSync("git", ["clean", "-fd"], { cwd, stdio: "ignore" });
}

export function prepareStagedChanges({
  cwd,
  structuredOutputFile,
  patchFile,
  stageDir,
  stageSubdir,
  enforceRestrictedPaths,
  standardsDir,
  runPrePushGate = false,
  prePushCommand = "",
  prePushTimeoutMs,
}) {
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
    const summaryRes = spawnSync("git", ["apply", "--summary", patchFile], {
      cwd,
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
      stdio: "ignore",
    });
    if (checkRes.status !== 0) {
      return skip("patch failed git apply --check");
    }
    execFileSync("git", ["apply", patchFile], { cwd, stdio: "inherit" });
    execFileSync("git", ["add", "-A"], { cwd, stdio: "inherit" });
  }

  if (stageDir && stageSubdir && fs.existsSync(stageDir)) {
    const targetDir = path.join(cwd, stageSubdir);
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of fs.readdirSync(stageDir)) {
      const src = path.join(stageDir, name);
      if (!fs.statSync(src).isFile()) continue;
      fs.copyFileSync(src, path.join(targetDir, name));
    }
    execFileSync("git", ["add", stageSubdir], { cwd, stdio: "inherit" });
  }

  const rawDiff = execFileSync("git", ["diff", "--cached", "--raw", "-z", "--no-renames"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (!rawDiff) return skip();

  const entries = parseGitRawCachedDiff(rawDiff);
  const validation = validateStagedEntries(entries, { enforceRestrictedPaths });
  if (!validation.ok) {
    resetWorkingTree(cwd);
    return skip(validation.reason.slice(0, 240));
  }
  const contentRejection = findContentRejection({ cwd, standardsDir });
  if (contentRejection) {
    resetWorkingTree(cwd);
    return skip(contentRejection);
  }
  if (runPrePushGate || (typeof prePushCommand === "string" && prePushCommand.trim() !== "")) {
    const gateRejection = findPrePushGateRejection({
      cwd,
      prePushCommand,
      standardsDir,
      timeoutMs: prePushTimeoutMs,
    });
    if (gateRejection) {
      resetWorkingTree(cwd);
      return skip(gateRejection);
    }
  }

  const additions = [];
  const deletions = [];
  for (const entry of entries) {
    if (entry.status === "D") {
      deletions.push({ path: entry.path });
    } else {
      const contentBuf = execFileSync("git", ["show", `:0:${entry.path}`], {
        cwd,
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
