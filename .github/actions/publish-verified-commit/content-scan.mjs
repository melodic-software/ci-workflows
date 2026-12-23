import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const STANDARDS_CONTENT_SCAN =
  "components/lefthook/guardrails/pre-commit-content.sh";
const MAX_REPORTED_FINDINGS = 5;
const NOT_A_FIX =
  "Not a fix: an allow marker, an exemption, or publishing without the scan.";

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
      env: { ...process.env, GH_TOKEN: "" },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const report = scan.stderr ?? "";
  if (scan.status === 0 && !report.trim()) return "";
  return `content scan rejected the patch: ${summarizeScanReport(report)} ${NOT_A_FIX}`;
}
