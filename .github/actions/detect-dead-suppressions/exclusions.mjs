import { requireStaticAnalysisExclusions } from "#automation-core/config";
import { globMatchesPath } from "#automation-core/runtime";

import { leavesOut } from "../check-static-analysis/tools/file-scoped.mjs";

const SETTING =
  "In the workflow that calls maintenance-file-recurring-issues.yml, dead-suppressions-exclude";

function parseEntries(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${SETTING}: Expected a JSON list, found a syntax error: ${error.message}. Fix: write a list such as [{"glob": "seeds/**", "reason": "why the suppressions must stay"}]. Not a fix: removing an entry that is still needed`,
      { cause: error },
    );
  }
}

export function readExclusions(text = "") {
  if (text.trim() === "") return [];
  return requireStaticAnalysisExclusions(parseEntries(text), SETTING);
}

export function applyExclusions({ dead, unjudgedFiles }, exclusions) {
  const isLeftOut = (exclusion, { path, rule }) => leavesOut(exclusion, { file: path, code: rule });
  const counted = exclusions.map((exclusion) => ({
    ...exclusion,
    count: dead.filter((suppression) => isLeftOut(exclusion, suppression)).length,
  }));
  return {
    listed: dead.filter(
      (suppression) => !exclusions.some((entry) => isLeftOut(entry, suppression)),
    ),
    used: counted.filter(({ count }) => count > 0),
    idle: counted.filter(
      ({ count, glob }) =>
        count === 0 && !unjudgedFiles.some((file) => globMatchesPath(glob, file)),
    ),
  };
}
