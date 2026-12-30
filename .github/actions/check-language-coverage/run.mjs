import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { createStandardsPolicyAction } from "../../scripts/standards-policy-action.mjs";

function formatStats(stats) {
  if (stats === undefined) return "";
  const reasons = Object.entries(stats.excluded).sort(([, a], [, b]) => b - a);
  const total = reasons.reduce((sum, [, count]) => sum + count, 0);
  const lines = reasons.map(([reason, count]) => `\n  ${String(count)}: ${reason}`);
  return ` (${String(stats.checked)} file(s) checked, ${String(total)} excluded)${lines.join("")}`;
}

const action = createStandardsPolicyAction({
  check: "language-coverage",
  title: "Language coverage",
  checker: "components/check-defaults/check-language-coverage.mjs",
  buildArgs: (targetRoot) => ["--root", targetRoot, "--json"],
  isBlockingFinding: () => true,
  formatPassedDetail: formatStats,
});

export const runLanguageCoverage = action.run;
export const main = action.main;

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  action.runCli();
}
