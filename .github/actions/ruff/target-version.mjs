import { resolveRuffTargetVersion } from "../check-static-analysis/tools/ruff.mjs";

process.stdout.write(
  resolveRuffTargetVersion(process.cwd(), process.env.CONFIG, process.env),
);
