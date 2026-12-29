import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { createStandardsPolicyAction } from "../../scripts/standards-policy-action.mjs";

const action = createStandardsPolicyAction({
  check: "language-coverage",
  title: "Language coverage",
  checker: "components/check-defaults/check-language-coverage.mjs",
  buildArgs: (targetRoot) => ["--root", targetRoot, "--json"],
  isBlockingFinding: () => true,
});

export const runLanguageCoverage = action.run;
export const main = action.main;

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  action.runCli();
}
