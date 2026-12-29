import fs from "node:fs";
import path from "node:path";

import { readConfinedRegularFile } from "../actions/collect-review-standards/collect.mjs";

export const OWNER_STOPS_FILE_NAME = "owner-stops.md";
const SOURCE_PATH = "standards/review/policy-defaults.md";
const SECTION = /^## Owner stop contract\n[\s\S]*?(?=^## |(?![\s\S]))/mu;

/**
 * Writes the section "Owner stop contract" of melodic-software/standards into
 * the context folder of an agent. It is the only list of what is reserved for
 * the owner, so a run without it stops instead of using a copy.
 */
export function stageOwnerStops(env) {
  const root = (env.STANDARDS_DIR || "").trim();
  const section = root
    ? readConfinedRegularFile({ rootDir: root, relativePath: SOURCE_PATH })?.match(SECTION)?.[0]
    : undefined;
  if (!section) {
    throw new Error(
      `The section "Owner stop contract" of ${SOURCE_PATH} in melodic-software/standards cannot be read${root ? "" : ": STANDARDS_DIR is not set"}. Fix: re-run the job if the standards download failed, or restore the section on main in melodic-software/standards. Not a fix: a copy of the list here.`,
    );
  }
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.CONTEXT_DIR, OWNER_STOPS_FILE_NAME), section, "utf8");
}
