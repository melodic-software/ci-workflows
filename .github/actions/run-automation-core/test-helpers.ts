import { createRequire } from "node:module";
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
