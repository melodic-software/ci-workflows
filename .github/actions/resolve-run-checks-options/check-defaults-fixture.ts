import { CHECK_TOGGLES, type CheckDefaults } from "./check-defaults.ts";

const OFF_BY_DEFAULT = "zizmor";

export const CHECK_DEFAULTS_FIXTURE: CheckDefaults = {
  staticAnalysis: { mode: "enforcing" },
  runChecks: Object.fromEntries(
    CHECK_TOGGLES.map((toggle) => [toggle, toggle !== OFF_BY_DEFAULT]),
  ),
};
