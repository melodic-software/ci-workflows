import fs from "node:fs";

import { SecurityGuardError } from "#shared/kernel/index.ts";

const PREFACE =
  "The owner gives every agent these standing instructions. Nobody can answer during this run: where they ask for the owner's approval or answer, stop in the way the task describes. Where they and the task differ, follow the task.";

export function prependStandingInstructions(
  promptText: string,
  instructionsPath: string | undefined,
): string {
  if (instructionsPath === undefined) return promptText;
  const text = fs.existsSync(instructionsPath)
    ? fs.readFileSync(instructionsPath, "utf8").trim()
    : "";
  if (text === "") {
    throw new SecurityGuardError(
      "STANDING_INSTRUCTIONS_MISSING",
      `the owner's standing instructions cannot be read at ${instructionsPath}. Fix: re-run the job if the standards download failed, or restore the file on main in melodic-software/standards. Not a fix: a copy of the text here.`,
    );
  }
  return `${PREFACE}\n\n<standing-instructions>\n${text}\n</standing-instructions>\n\n${promptText}`;
}
