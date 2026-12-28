import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { createStandardsPolicyAction } from "../../scripts/standards-policy-action.mjs";

const action = createStandardsPolicyAction({
  check: "glossary-policy",
  title: "Glossary policy",
  checker: "components/glossary-policy/check-glossaries.mjs",
  buildArgs: (targetRoot) => ["--repo", targetRoot, "--json"],
  isBlockingFinding: () => true,
  formatPassedDetail: (stats) =>
    typeof stats?.glossaryCount === "number"
      ? ` (${String(stats.glossaryCount)} glossary file(s), ${String(stats.termCount ?? 0)} term(s))`
      : "",
});

export const runGlossaryPolicy = action.run;
export const main = action.main;

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  action.runCli();
}
