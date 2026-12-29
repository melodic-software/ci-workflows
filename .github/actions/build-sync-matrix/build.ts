import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface BuildSyncMatrixDeps {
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

interface MatrixDocument {
  readonly include?: ReadonlyArray<{ readonly repo?: unknown }>;
}

function parseMatrix(raw: string, label: string): MatrixDocument {
  const parsed = JSON.parse(raw) as MatrixDocument;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.include)) {
    throw new Error(`${label} is missing an include array`);
  }
  return parsed;
}

function listTargets(matrix: MatrixDocument): string[] {
  const repos = (matrix.include ?? []).map((entry) => {
    if (typeof entry?.repo !== "string" || entry.repo.length === 0) {
      throw new Error("manifest entry missing repo");
    }
    return entry.repo;
  });
  if (repos.length === 0) {
    throw new Error("manifest contains no targets");
  }
  if (new Set(repos).size !== repos.length) {
    throw new Error("manifest contains duplicate targets");
  }
  return repos.sort((a, b) => (a < b ? -1 : 1));
}

function reportFailure(
  result: Pick<SpawnSyncReturns<string>, "status" | "stderr">,
  writeStderr: (chunk: string) => void,
): number {
  if (result.stderr) writeStderr(result.stderr);
  return result.status ?? 1;
}

export function buildSyncMatrix(
  env: NodeJS.ProcessEnv = process.env,
  deps: BuildSyncMatrixDeps = {},
): number {
  const { spawn = defaultSpawn, writeStderr = (chunk: string) => process.stderr.write(chunk) } =
    deps;
  const { MANIFEST: manifest = "", TARGETS: targets = "", GITHUB_OUTPUT: outputFile } = env;
  const filtered = spawn(
    "bash",
    [
      "distribution/sync-manifest.sh",
      "matrix",
      "--source-root",
      ".",
      "--manifest",
      manifest,
      "--targets",
      targets,
    ],
    { encoding: "utf8" },
  );
  if (filtered.status !== 0) return reportFailure(filtered, writeStderr);

  const full = spawn(
    "bash",
    ["distribution/sync-manifest.sh", "matrix", "--source-root", ".", "--manifest", manifest],
    { encoding: "utf8" },
  );
  if (full.status !== 0) return reportFailure(full, writeStderr);

  try {
    const matrix = (filtered.stdout ?? "").trim();
    const { include = [] } = parseMatrix(matrix, "filtered matrix");
    const fullMatrix = parseMatrix((full.stdout ?? "").trim(), "full matrix");
    const expectedRepositories = JSON.stringify(listTargets(fullMatrix));
    if (outputFile) {
      fs.appendFileSync(
        outputFile,
        `expected-repositories=${expectedRepositories}\nmatrix=${matrix}\ntarget-count=${include.length}\n`,
      );
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`${message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = buildSyncMatrix();
}
