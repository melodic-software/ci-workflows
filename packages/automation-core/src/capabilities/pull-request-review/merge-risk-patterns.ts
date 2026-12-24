interface PathTokenSpec {
  readonly base: string;
  readonly suffix?: string;
  readonly mixedCases?: readonly string[];
  readonly negativeLookbehind?: string;
}

function buildTokenBranches(spec: PathTokenSpec): readonly string[] {
  const lower = spec.base.toLowerCase();
  const title = `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
  const upper = spec.base.toUpperCase();
  const suffix = spec.suffix ?? "";
  const upperSuffix = suffix.toUpperCase();
  const lb = spec.negativeLookbehind ?? "";
  const titledForms = [title, ...(spec.mixedCases ?? [])].join("|");
  return [
    `(?:^|[/_.-])${lb}${lower}${suffix}(?=$|[/_.-]|[A-Z])`,
    `(?:^|[/_A-Za-z0-9.-])${lb}(?:${titledForms})${suffix}(?=$|[/_.-]|[A-Z])`,
    `(?:^|[/_a-z0-9.-])${lb}${upper}${upperSuffix}(?=$|[/_.-]|[A-Z][a-z])`,
  ];
}

function compilePathTokenPattern(
  tokens: readonly PathTokenSpec[],
  extraBranches: readonly string[] = [],
): RegExp {
  const branches = [...extraBranches, ...tokens.flatMap((token) => buildTokenBranches(token))];
  return new RegExp(branches.join("|"), "u");
}

const SECURITY_PATH_TOKENS: readonly PathTokenSpec[] = Object.freeze([
  { base: "security" },
  {
    base: "auth",
    suffix: "(?:n|z|enticat(?:e|ion|or)|oriz(?:e|ation))?",
  },
  { base: "oauth", suffix: "2?", mixedCases: ["OAuth"] },
  { base: "rbac" },
  { base: "token", suffix: "s?" },
  { base: "secret", suffix: "s?" },
  { base: "sandbox", suffix: "(?:ed|es|ing)?" },
  { base: "permission", suffix: "s?" },
  { base: "trust", suffix: "(?:ed|s)?" },
  { base: "untrusted" },
  { base: "zizmor" },
  { base: "gitleaks" },
]);

export const SECURITY_PATH_PATTERN = compilePathTokenPattern(SECURITY_PATH_TOKENS, [
  "(?:^|/)\\.github/workflows/",
  "(?:^|/)\\.claude/",
  "(?:^|/)[Cc][Oo][Dd][Ee][Oo][Ww][Nn][Ee][Rr][Ss]$",
]);

const BILLING_PATH_TOKENS: readonly PathTokenSpec[] = Object.freeze([
  { base: "billing" },
  { base: "cost", suffix: "s?" },
  {
    base: "runner",
    suffix: "s?",
    negativeLookbehind: "(?<!(?:[Tt]est|[Ss]pec|TEST|SPEC)[_.-]?)",
  },
  { base: "pulumi" },
  { base: "terraform" },
  { base: "bicep" },
  { base: "azure" },
  { base: "iac", mixedCases: ["IaC"] },
  { base: "quota", suffix: "s?" },
]);

export const BILLING_PATH_PATTERN = compilePathTokenPattern(BILLING_PATH_TOKENS, [
  "\\.[Tt][Ff](?:[Vv][Aa][Rr][Ss])?$",
  "\\.[Bb][Ii][Cc][Ee][Pp](?:[Pp][Aa][Rr][Aa][Mm])?$",
]);

export const HOLD_PATH_FLOOR: readonly {
  readonly id: string;
  readonly pattern: RegExp;
}[] = Object.freeze([
  Object.freeze({ id: "**/CODEOWNERS", pattern: /(?:^|\/)CODEOWNERS$/iu }),
  Object.freeze({ id: "**/.gitmodules", pattern: /(?:^|\/)\.gitmodules$/iu }),
  Object.freeze({ id: "automation.json", pattern: /^(?:\.github\/)?automation\.json$/iu }),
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

export const NEVER_SKIP_SPEC_PATTERNS = Object.freeze([
  /^\.github\/prompts\//u,
  /^packages\/automation-core\/src\/capabilities\/[^/]+\/(?:[^/]+\.md|[^/]+\.(?:manifest|schema)\.json)$/u,
  /^\.github\/(?:workflows|actions)\//u,
  /^\.claude\//u,
  /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/u,
]);

const PROTECTED_FROM_ROUTINE_EXCLUSION_PATTERNS: readonly RegExp[] = Object.freeze([
  /^\.github\//iu,
  /^\.(?:claude|gemini|cursor|codex|agents|githooks)\//iu,
  /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|COPILOT|SKILL|REVIEW|SECURITY)\.md$/iu,
  /(?:^|\/)CODEOWNERS$/iu,
  /^docs\/(?:conventions|contracts|review)\//iu,
  /(?:^|\/)(?:hooks|evals|fixtures)\//iu,
  /\.(?:tf|tfvars|bicep|bicepparam|sql|pem|key|crt|p12|pfx)$/iu,
]);

const ROUTINE_DOC_OR_TEST_PATTERNS: readonly RegExp[] = Object.freeze([
  /^docs\/.+\.(?:md|mdx|txt)$/iu,
  /^\.changes(?:et)?\/.+\.md$/iu,
  /^(?:README|CHANGELOG)(?:[._-][A-Za-z0-9._-]+)?\.(?:md|mdx|txt)$/iu,
  /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|cs|sh|ps1)$/iu,
  /(?:^|\/)test_[^/]+\.py$/iu,
  /_test\.go$/iu,
  /(?:^|\/)(?:__tests__|tests)\/.+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|cs|sh|ps1)$/iu,
]);

export function isRoutineDocOrTestPath(filename: string): boolean {
  if (NEVER_SKIP_SPEC_PATTERNS.some((re) => re.test(filename))) {
    return false;
  }
  if (PROTECTED_FROM_ROUTINE_EXCLUSION_PATTERNS.some((re) => re.test(filename))) {
    return false;
  }
  return ROUTINE_DOC_OR_TEST_PATTERNS.some((re) => re.test(filename));
}
