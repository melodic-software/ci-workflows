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

export function buildSyncMatrix(
  env: NodeJS.ProcessEnv = process.env,
  deps: BuildSyncMatrixDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const writeStderr =
    deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));

  const manifest = env.MANIFEST ?? "";
  const targets = env.TARGETS ?? "";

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
  if (filtered.status !== 0) {
    if (filtered.stderr) writeStderr(filtered.stderr);
    return filtered.status ?? 1;
  }

  const full = spawn(
    "bash",
    [
      "distribution/sync-manifest.sh",
      "matrix",
      "--source-root",
      ".",
      "--manifest",
      manifest,
    ],
    { encoding: "utf8" },
  );
  if (full.status !== 0) {
    if (full.stderr) writeStderr(full.stderr);
    return full.status ?? 1;
  }

  try {
    const matrixRaw = (filtered.stdout ?? "").trim();
    const matrixDoc = parseMatrix(matrixRaw, "filtered matrix");
    const fullDoc = parseMatrix((full.stdout ?? "").trim(), "full matrix");
    const repos = (fullDoc.include ?? []).map((entry) => {
      if (typeof entry?.repo !== "string" || entry.repo.length === 0) {
        throw new Error("manifest entry missing repo");
      }
      return entry.repo;
    });
    if (repos.length === 0) {
      throw new Error("manifest contains no targets");
    }
    const unique = new Set(repos);
    if (unique.size !== repos.length) {
      throw new Error("manifest contains duplicate targets");
    }
    const expectedRepositories = JSON.stringify([...repos].sort());
    const targetCount = String((matrixDoc.include ?? []).length);

    if (env.GITHUB_OUTPUT) {
      fs.appendFileSync(
        env.GITHUB_OUTPUT,
        `expected-repositories=${expectedRepositories}\nmatrix=${matrixRaw}\ntarget-count=${targetCount}\n`,
      );
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`${message}\n`);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = buildSyncMatrix();
}
