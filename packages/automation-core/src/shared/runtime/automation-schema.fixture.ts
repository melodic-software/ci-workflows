import { existsSync } from "node:fs";
import path from "node:path";

import { compileSchemaFromFile } from "#shared/runtime/index.ts";

export function findRepoRoot(): string {
  let dir = import.meta.dirname;
  while (
    dir !== path.dirname(dir) &&
    !existsSync(path.join(dir, "automation.json"))
  ) {
    dir = path.dirname(dir);
  }
  return dir;
}

export const compileAutomationSchema = () =>
  compileSchemaFromFile(
    path.join(findRepoRoot(), "schemas", "v1", "automation.schema.json"),
  );
