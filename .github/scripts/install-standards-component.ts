import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const NPM_CI_ARGS =
  "ci --omit=dev --ignore-scripts --no-audit --no-fund --fetch-retries=8 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=60000".split(
    " ",
  );
const TIMED_OUT = 124;
const DEFAULT_TIMEOUT_SECONDS = 150;

interface StandardsComponent {
  readonly standardsRoot: string;
  readonly component: string;
  readonly entry: string;
  readonly timeoutSeconds?: number;
}

export function installStandardsComponent({
  standardsRoot,
  component,
  entry,
  timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
}: StandardsComponent): { readonly problem?: string } {
  const directory = path.join(standardsRoot, "components", component);
  if (standardsRoot === "" || !fs.existsSync(path.join(directory, entry))) {
    return {
      problem: `components/${component}/${entry} is missing from the melodic-software/standards checkout; check out a ref that ships it`,
    };
  }
  const limit = String(timeoutSeconds);
  const { status, stderr, error } = spawnSync(
    "timeout",
    ["--kill-after=10", limit, "npm", ...NPM_CI_ARGS, "--prefix", directory],
    { encoding: "utf8" },
  );
  if (status === 0) return {};
  const cause =
    status === TIMED_OUT
      ? `no result within ${limit} s ${stderr}`
      : stderr || String(error);
  return {
    problem: `npm ci failed in standards components/${component}: ${cause.trim()}`,
  };
}
