import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { findContentRejection } from "../publish-verified-commit/content-scan.mjs";

const ALLOWED_STAGED_FILES = ["explore.md", "research.md"];

export function scanStagedInvestigationFiles({
  stageDir,
  standardsDir,
  findRejection = findContentRejection,
}) {
  if (!stageDir || !fs.existsSync(stageDir)) return "";
  const stagedFiles = ALLOWED_STAGED_FILES.filter((name) =>
    fs.existsSync(path.join(stageDir, name)),
  );
  if (stagedFiles.length === 0) return "";
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "investigation-scan-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tempRepo, stdio: "ignore" });
    for (const name of stagedFiles) {
      fs.copyFileSync(path.join(stageDir, name), path.join(tempRepo, name));
    }
    execFileSync("git", ["add", "--", ...stagedFiles], { cwd: tempRepo, stdio: "ignore" });
    return findRejection({ cwd: tempRepo, standardsDir });
  } finally {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rejection = scanStagedInvestigationFiles({
    stageDir: process.env.STAGE_DIR || "",
    standardsDir: process.env.STANDARDS_DIR || "",
  });
  if (rejection) {
    process.stdout.write(`::error::Investigation artifact blocked by content scan: ${rejection}\n`);
    process.exit(1);
  }
}
