import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

export const configFiles = () =>
  new Set(
    [process.env.CONFIG_PATH ?? "", "automation.json", ".github/automation.json"]
      .map((file) => path.posix.normalize(file.trim()))
      .filter((file) => file !== "." && existsSync(file)),
  );

export function refuse(file, rejections) {
  for (const rejection of rejections) {
    const problem = `${file}: ${rejection.path}: ${rejection.message}`;
    process.stderr.write(`${problem.replaceAll(/[\r\n]/gu, " ")}\n`);
  }
  process.exitCode = 1;
}
