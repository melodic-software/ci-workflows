import { existsSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function prepareOutputDir(
  payload: Readonly<Record<string, unknown>>,
  runId: string,
): string {
  const baseTmp = trimmed(process.env.RUNNER_TEMP) || os.tmpdir();
  const outputDir =
    trimmed(payload.outputDir) || path.join(baseTmp, `automation-adapter-${runId}-${process.pid}`);
  mkdirSync(outputDir, { recursive: true });
  return outputDir;
}

export function resolveCliDir(payload: Readonly<Record<string, unknown>>): string | undefined {
  const explicit = trimmed(payload.cliDir);
  if (explicit !== "") return explicit;
  const binary = trimmed(payload.binary);
  if (binary === "" || !path.isAbsolute(binary)) return undefined;
  return existsSync(binary) ? realpathSync(binary) : path.resolve(binary);
}
