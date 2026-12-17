import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;
const SHA40_RE = /^[0-9a-f]{40}$/u;

export interface ValidatePrReviewDeps {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: { readonly encoding: "utf8" },
  ) => Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr">;
  readonly writeStderr?: (chunk: string) => void;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { readonly encoding: "utf8" },
): Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr"> {
  return spawnSync(command, [...args], { encoding: options.encoding });
}

export function validatePrReviewInputs(
  env: NodeJS.ProcessEnv = process.env,
  deps: ValidatePrReviewDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const writeStderr =
    deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));

  const prNumber = env.PR_NUMBER ?? "";
  const headSha = env.HEAD_SHA ?? "";

  if (!POSITIVE_INT_RE.test(prNumber)) {
    writeStderr("pr-number must be a positive integer.\n");
    return 1;
  }
  if (!SHA40_RE.test(headSha)) {
    writeStderr("head-sha must be a 40-hex commit SHA.\n");
    return 1;
  }

  const rev = spawn("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  if (rev.status !== 0) {
    if (rev.stderr) writeStderr(rev.stderr);
    return rev.status ?? 1;
  }
  const checkedOutSha = (rev.stdout ?? "").trim();
  if (checkedOutSha === headSha) {
    writeStderr("Base checkout unexpectedly matches PR head-sha.\n");
    return 1;
  }

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `base-sha=${checkedOutSha}\nhead-sha=${headSha}\n`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = validatePrReviewInputs();
}
