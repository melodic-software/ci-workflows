import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const STANDARDS_CONTENT_SCAN =
  "components/lefthook/guardrails/pre-commit-content.sh";
const MAX_REPORTED_FINDINGS = 5;
const NOT_A_FIX =
  "Not a fix: an allow marker, an exemption, or publishing without the scan.";
const UNREAD_FILE_FIX =
  "Fix: leave the named file out of the agent's patch, split it into files below the limit, or have a person commit it through a normal pull request. Not a fix: checking the file by hand and running again.";

function describeMissingScanner({ cwd, standardsDir }) {
  if (
    !standardsDir ||
    !fs.existsSync(path.join(standardsDir, STANDARDS_CONTENT_SCAN))
  ) {
    return `the standards rules (${STANDARDS_CONTENT_SCAN}) are missing. Fix: make the "Download standards" step of publish-verified-commit deliver them.`;
  }
  const gitleaks = spawnSync("gitleaks", ["version"], { cwd, stdio: "ignore" });
  if (gitleaks.status !== 0) {
    return 'gitleaks does not run. Fix: make the "Install gitleaks" step of publish-verified-commit put it on PATH.';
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

export function findContentRejection({ cwd, standardsDir }) {
  const missingScanner = describeMissingScanner({ cwd, standardsDir });
  if (missingScanner) {
    return `content scan did not run: ${missingScanner} ${NOT_A_FIX}`;
  }
  const scan = spawnSync(
    "bash",
    [path.join(standardsDir, STANDARDS_CONTENT_SCAN)],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        ...gitEnvWithUnlimitedRenameDetection(),
        GH_TOKEN: "",
        GUARDRAILS_BUILTIN_EXEMPTIONS: "off",
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const report = scan.stderr ?? "";
  if (scan.status === 0 && !report.trim()) return "";
  const summary = summarizeScanReport(report);
  if (scan.status === 0) {
    return `content scan did not read the whole patch: ${summary} ${UNREAD_FILE_FIX}`;
  }
  const rejection = `content scan rejected the patch: ${summary}`;
  return rejection.includes("Not a fix: ")
    ? rejection
    : `${rejection} ${NOT_A_FIX}`;
}
