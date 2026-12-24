import fs from "node:fs";

import {
  lockfileProblem,
  manifestProblem,
} from "../actions/check-static-analysis/tools/package-policy.mjs";

const policy = { allowRootFields: true, allowBundled: true };

function findProblem() {
  if (!fs.existsSync("package.json")) return "package.json is not there";
  return (
    manifestProblem(fs.readFileSync("package.json", "utf8"), policy) ||
    lockfileProblem(fs.readFileSync("package-lock.json", "utf8"), policy)
  );
}

process.stdout.write(findProblem());
