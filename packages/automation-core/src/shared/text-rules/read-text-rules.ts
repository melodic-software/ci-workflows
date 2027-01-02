import { readFileSync } from "node:fs";
import path from "node:path";

import {
  ISSUE_RULES_FILE,
  PR_RULES_FILE,
  parseTextNames,
  parseTextRules,
  TEXT_NAMES_FROM_IDS,
  type TextNames,
  type TextRules,
} from "./text-rules.ts";

const FIX =
  "Fix: re-run the job if the download of standards failed; else set STANDARDS_DIR to a checkout of melodic-software/standards, as the action download-standards prints it. Not a fix: writing the names into this repository.";

function readRulesFile(root: string, file: string): unknown {
  try {
    return JSON.parse(readFileSync(path.join(root, file), "utf8"));
  } catch (error) {
    throw new Error(
      `The rules for pull request and issue texts cannot be read from ${file} in STANDARDS_DIR (${root}): ${error instanceof Error ? error.message : String(error)}. ${FIX}`,
    );
  }
}

function readRulesFiles(standardsDir: string | undefined): {
  readonly policy: unknown;
  readonly contract: unknown;
} {
  const root = standardsDir?.trim() ?? "";
  if (root === "") {
    throw new Error(
      `STANDARDS_DIR is not set, so the rules for pull request and issue texts cannot be read from ${PR_RULES_FILE} and ${ISSUE_RULES_FILE}. ${FIX}`,
    );
  }
  return {
    policy: readRulesFile(root, PR_RULES_FILE),
    contract: readRulesFile(root, ISSUE_RULES_FILE),
  };
}

export function readTextRules(standardsDir: string | undefined): TextRules {
  return parseTextRules(readRulesFiles(standardsDir));
}

export function readTextNames(standardsDir: string | undefined): TextNames {
  if (!standardsDir?.trim()) return TEXT_NAMES_FROM_IDS;
  try {
    return parseTextNames(readRulesFiles(standardsDir));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `::warning::This text takes its names from the ids: ${reason.replaceAll(/\s+/gu, " ")}`,
    );
    return TEXT_NAMES_FROM_IDS;
  }
}
