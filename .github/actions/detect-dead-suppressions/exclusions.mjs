import { requireStaticAnalysisExclusions } from "#automation-core/config";

import { leavesOut } from "../check-static-analysis/tools/file-scoped.mjs";
import { parseJson } from "../check-static-analysis/tools/strictest-limits.mjs";

const SETTING = "dead-suppressions-exclude";

export function readExclusions(text = "") {
  if (text.trim() === "") return [];
  return requireStaticAnalysisExclusions(parseJson(text, SETTING, "[]"), SETTING);
}

export function applyExclusions(dead, exclusions) {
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
    idle: counted.filter(({ count }) => count === 0),
  };
}
