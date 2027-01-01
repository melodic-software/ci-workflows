import { cpSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

type Env = Readonly<Record<string, string | undefined>>;

export const { makeTemporaryDirectory }: { makeTemporaryDirectory: (prefix: string) => string } =
  createRequire(import.meta.url)("../../scripts/temporary-directories.cjs");

function setEnv(values: Env): void {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

export async function withEnv<T>(values: Env, run: () => T | Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  setEnv(values);
  try {
    return await run();
  } finally {
    setEnv(saved);
  }
}

export async function captureStderr<T>(run: () => Promise<T>) {
  const { write } = process.stderr;
  let log = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    log += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await run(), log };
  } finally {
    process.stderr.write = write;
  }
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

export const COMPILE_CACHE_FOLDER = "automation-core-compile-cache";

/** A copy of this repository's own code, without any installed npm package. */
export function createCleanRunnerTree(tmp: string): string {
  const cleanRoot = path.join(tmp, "repo");
  for (const entry of [
    "package.json",
    "package-lock.json",
    "packages/automation-core/package.json",
    "packages/automation-core/src",
    ".github/actions",
    ".github/scripts",
  ]) {
    cpSync(path.join(REPO_ROOT, entry), path.join(cleanRoot, entry), {
      recursive: true,
      filter: (source) => path.basename(source) !== "node_modules",
    });
  }
  return cleanRoot;
}
