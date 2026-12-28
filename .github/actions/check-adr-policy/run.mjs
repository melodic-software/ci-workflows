import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { createStandardsPolicyAction } from "../../scripts/standards-policy-action.mjs";

const action = createStandardsPolicyAction({
  check: "adr-policy",
  title: "ADR policy",
  checker: "components/adr-policy/check-adrs.mjs",
  buildArgs: (targetRoot) => ["--repo", targetRoot, "--format", "json"],
  isBlockingFinding: (finding) => finding.severity !== "warning",
  formatPassedDetail: (stats) =>
    typeof stats?.adrCount === "number" ? ` (${String(stats.adrCount)} ADR file(s))` : "",
});

export const runAdrPolicy = action.run;
export const main = action.main;

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  action.runCli();
}
