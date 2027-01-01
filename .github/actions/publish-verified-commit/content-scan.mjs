import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const STANDARDS_CONTENT_SCAN = "components/lefthook/guardrails/pre-commit-content.sh";
const MAX_REPORTED_FINDINGS = 5;
const NOT_A_FIX = "Not a fix: an allow marker, an exemption, or publishing without the scan.";
const UNREAD_FILE_FIX =
  "split it into files below the limit, or have a person commit it through a normal pull request. Not a fix: checking the file by hand and running again.";

function describeMissingScanner({ cwd, standardsDir }) {
  if (!standardsDir || !fs.existsSync(path.join(standardsDir, STANDARDS_CONTENT_SCAN))) {
    return `the standards rules (${STANDARDS_CONTENT_SCAN}) are missing. Fix: make the step of this job that downloads the standards deliver them.`;
  }
  const gitleaks = spawnSync("gitleaks", ["version"], { cwd, stdio: "ignore" });
  if (gitleaks.status !== 0) {
    return "gitleaks does not run. Fix: make the step of this job that installs it put it on PATH.";
  }
  return "";
}

function summarizeScanReport(stderr) {
  const lines = stderr.split("\n").filter((line) => line.trim());
  const guidance = lines.pop() ?? "the scan stopped without a result.";
  const hiddenCount = lines.length - MAX_REPORTED_FINDINGS;
  return [
    ...lines.slice(0, MAX_REPORTED_FINDINGS),
    ...(hiddenCount > 0 ? [`${String(hiddenCount)} more`] : []),
    guidance,
  ].join("; ");
}

function gitEnvWithUnlimitedRenameDetection() {
  const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${String(index)}`]: "diff.renameLimit",
    [`GIT_CONFIG_VALUE_${String(index)}`]: "0",
  };
}

function findUnreadFiles(report, files) {
  return files.flatMap((file) => {
    const [, notice] = report.split(`guardrails: ${file} is over `);
    const limit = notice?.split(", so the content scan did not read it")[0];
    return limit ? [{ file, limit }] : [];
  });
}

export function describeUnreadFiles(unreadFiles) {
  const names = unreadFiles.map(
    ({ file, size, limit, oldPath }) =>
      `${file} (${String(size)} bytes) is over ${limit}${oldPath ? `, so its old path ${oldPath} stays` : ""}`,
  );
  return `left out of the patch, because the content scan did not read it: ${names.join("; ")}. Fix: ${UNREAD_FILE_FIX}`;
}

export function scanStagedContent({ cwd, standardsDir, files }) {
  const missingScanner = describeMissingScanner({ cwd, standardsDir });
  if (missingScanner) {
    return {
      rejection: `content scan did not run: ${missingScanner} ${NOT_A_FIX}`,
      unreadFiles: [],
    };
  }
  const scan = spawnSync("bash", [path.join(standardsDir, STANDARDS_CONTENT_SCAN)], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      ...gitEnvWithUnlimitedRenameDetection(),
      GH_TOKEN: "",
      GUARDRAILS_BUILTIN_EXEMPTIONS: "off",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const report = scan.stderr ?? "";
  if (scan.status === 0 && !report.trim()) return { rejection: "", unreadFiles: [] };
  const summary = summarizeScanReport(report);
  if (scan.status === 0) {
    return {
      rejection: `content scan did not read the whole patch: ${summary} Fix: leave the named file out of the agent's patch, ${UNREAD_FILE_FIX}`,
      unreadFiles: findUnreadFiles(report, files),
    };
  }
  const rejection = `content scan rejected the patch: ${summary}`;
  return {
    rejection: rejection.includes("Not a fix: ") ? rejection : `${rejection} ${NOT_A_FIX}`,
    unreadFiles: [],
  };
}

export function findContentRejection({ cwd, standardsDir }) {
  return scanStagedContent({ cwd, standardsDir, files: [] }).rejection;
}
