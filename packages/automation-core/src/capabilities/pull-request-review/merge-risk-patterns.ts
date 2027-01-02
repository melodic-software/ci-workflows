import {
  CHECK_SETTINGS_PATTERN,
  compilePathTokenPattern,
  createPathMatcher,
  HARD_BILLING_INFRA_RULES,
  isHardBillingInfraPath,
  isRoutineDocOrTestPath,
  NEVER_SKIP_SPEC_PATTERNS,
  type PathMatcher,
  type PathMatcherRule,
  type PathTokenSpec,
  ROUTINE_PATH_MATCHER,
  ROUTINE_PATH_MATCHER_RULES,
  SECURITY_PATH_PATTERN,
} from "#shared/kernel/index.ts";

export {
  compilePathTokenPattern,
  createPathMatcher,
  isHardBillingInfraPath,
  isRoutineDocOrTestPath,
  NEVER_SKIP_SPEC_PATTERNS,
  type PathMatcher,
  type PathMatcherRule,
  type PathTokenSpec,
  ROUTINE_PATH_MATCHER,
  ROUTINE_PATH_MATCHER_RULES,
  SECURITY_PATH_PATTERN,
};

const BILLING_CORE_TOKENS: readonly PathTokenSpec[] = Object.freeze([
  { base: "billing" },
  { base: "cost", suffix: "s?" },
  { base: "runner", suffix: "s?", negativeLookbehind: "(?<!(?:[Tt]est|[Ss]pec|TEST|SPEC)[_.-]?)" },
  { base: "pulumi" },
  { base: "terraform" },
  { base: "bicep" },
  { base: "iac", mixedCases: ["IaC"] },
  { base: "quota", suffix: "s?" },
]);

export const BILLING_PATH_MATCHER_RULES: readonly PathMatcherRule[] = Object.freeze([
  Object.freeze({
    id: "billing-core-tokens",
    include: Object.freeze([compilePathTokenPattern(BILLING_CORE_TOKENS)]),
  }),
  ...HARD_BILLING_INFRA_RULES,
]);

export const BILLING_PATH_PATTERN: PathMatcher = createPathMatcher(BILLING_PATH_MATCHER_RULES);

export const HOLD_PATH_FLOOR: readonly { readonly id: string; readonly pattern: RegExp }[] =
  Object.freeze([
    Object.freeze({ id: "**/CODEOWNERS", pattern: /(?:^|\/)CODEOWNERS$/iu }),
    Object.freeze({ id: "**/.gitmodules", pattern: /(?:^|\/)\.gitmodules$/iu }),
    Object.freeze({ id: "check-settings", pattern: CHECK_SETTINGS_PATTERN }),
    Object.freeze({ id: ".github/workflows/**", pattern: /^\.github\/workflows\//iu }),
    Object.freeze({ id: "docs/review/**", pattern: /^docs\/review\//iu }),
    Object.freeze({
      id: "docs/conventions/pr-pipeline.yaml",
      pattern: /^docs\/conventions\/pr-pipeline\.ya?ml$/iu,
    }),
  ]);

export function matchHoldPathFloor(filenames: readonly string[]): readonly string[] {
  return Object.freeze(
    filenames.filter((name) => HOLD_PATH_FLOOR.some((entry) => entry.pattern.test(name))),
  );
}
