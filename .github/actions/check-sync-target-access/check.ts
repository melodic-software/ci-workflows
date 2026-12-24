import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export function checkSyncTargetAccess(
  env: NodeJS.ProcessEnv = process.env,
  writeStdout: (chunk: string) => void = (chunk) => process.stdout.write(chunk),
): number {
  const target = env.TARGET ?? "";
  const rawUnreachable = env.UNREACHABLE ?? "";

  let unreachable: unknown;
  try {
    unreachable = JSON.parse(rawUnreachable);
  } catch {
    unreachable = null;
  }
  if (!Array.isArray(unreachable)) {
    writeStdout("::error::The attest job reported no unreachable-repositories list.\n");
    return 1;
  }

  if (unreachable.some((entry) => entry === target)) {
    writeStdout(
      `::error::The melodic-standards-sync App cannot reach ${target}: check that the repository exists and that the sync manifest has its current name, then re-run all jobs (a re-run of this job alone reuses the old attestation), or let the next sync carry it.\n`,
    );
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = checkSyncTargetAccess();
}
