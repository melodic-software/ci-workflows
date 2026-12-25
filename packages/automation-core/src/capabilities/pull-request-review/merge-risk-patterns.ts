export interface PathTokenSpec {
  readonly base: string;
  readonly suffix?: string;
  readonly mixedCases?: readonly string[];
  readonly negativeLookbehind?: string;
}

export interface PathMatcher {
  readonly test: (filename: string) => boolean;
}

export interface PathMatcherRule {
  readonly id: string;
  readonly include: readonly RegExp[];
  readonly requireAll?: readonly RegExp[] | undefined;
  readonly exclude?: readonly RegExp[] | undefined;
}

export function createPathMatcher(rules: readonly PathMatcherRule[]): PathMatcher {
  const frozenRules = Object.freeze([...rules]);
  return Object.freeze({
    test(filename: string): boolean {
      return frozenRules.some(
        (rule) =>
          rule.include.some((re) => re.test(filename)) &&
          (rule.requireAll?.every((re) => re.test(filename)) ?? true) &&
          !(rule.exclude?.some((re) => re.test(filename)) ?? false),
      );
    },
  });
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

export function compilePathTokenPattern(
  tokens: readonly PathTokenSpec[],
  extraBranches: readonly string[] = [],
): RegExp {
  const branches = [...extraBranches, ...tokens.flatMap((token) => buildTokenBranches(token))];
  return new RegExp(branches.join("|"), "u");
}

function isCleanRepoRelativePath(filename: string): boolean {
  if (
    typeof filename !== "string" ||
    filename === "" ||
    filename.includes("\0") ||
    filename.includes("\\")
  ) {
    return false;
  }
  if (filename.startsWith("/") || filename.startsWith("./")) {
    return false;
  }
  return !filename
    .split("/")
    .some((segment) => segment === "" || segment === "." || segment === "..");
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

const BILLING_CORE_TOKENS: readonly PathTokenSpec[] = Object.freeze([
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
  { base: "iac", mixedCases: ["IaC"] },
  { base: "quota", suffix: "s?" },
]);

const AZURE_TOKEN_PATTERN = compilePathTokenPattern([{ base: "azure", suffix: "(?:deploy)?" }]);

const AZURE_IAC_DIR_PATTERN =
  /(?:^|\/)(?:infra|infrastructure|iac|deploy|deployments?|cloud|stacks?|arm|terraform|bicep|pulumi)\//iu;

const AZURE_MANIFEST_PATTERNS: readonly RegExp[] = Object.freeze([
  /(?:^|\/)azure\.ya?ml$/iu,
  /(?:^|\/)\.?azure-pipelines[^/]*\.ya?ml$/iu,
  /(?:^|\/)\.?azure-pipelines\//iu,
]);

const AZURE_IAC_CLOUD_DEPLOY_PATTERNS: readonly RegExp[] = Object.freeze([
  /(?:^|\/)(?:azure|azure-(?:iac|infra(?:structure)?|deploy(?:ments?)?|cloud|arm|stacks?|resources?|clusters?|subscriptions?)|(?:infra(?:structure)?|iac|deploy(?:ments?)?|cloud|stacks?)-azure)\//iu,
  /(?:^|[/_.-])azure[-_.]?(?:deploy|deployer|deployment|deployments|infra|infrastructure|provision|provisioning|provisioner|arm|cloud|iac|stacks?|resources?|rg|clusters?|acr|vm|sku|subscriptions?)(?=$|[/_.-])/iu,
]);

const DEVELOPER_DOTFILE_OR_CLI_EXTENSION_EXCLUSIONS: readonly RegExp[] = Object.freeze([
  /(?:^|\/)(?:private_)?dot_/iu,
  /(?:^|\/)\.chezmoi(?:scripts)?\//iu,
  /(?:^|\/)run_(?:once|onchange)_/iu,
  /(?:^|[/_.-])azure[-_.]?cli(?=$|[/_.-])/iu,
  /(?:^|[/_.-])cli[-_.]?extensions?(?=$|[/_.-])/iu,
]);

const HARD_IAC_CORE_TOKENS: readonly PathTokenSpec[] = Object.freeze([
  { base: "pulumi" },
  { base: "terraform" },
  { base: "bicep" },
  { base: "iac", mixedCases: ["IaC"] },
]);

const HARD_BILLING_INFRA_RULES: readonly PathMatcherRule[] = Object.freeze([
  Object.freeze({
    id: "iac-template-extensions",
    include: Object.freeze([
      /\.[Tt][Ff](?:[Vv][Aa][Rr][Ss])?$/u,
      /\.[Bb][Ii][Cc][Ee][Pp](?:[Pp][Aa][Rr][Aa][Mm])?$/u,
    ]),
  }),
  Object.freeze({
    id: "iac-core-tokens",
    include: Object.freeze([compilePathTokenPattern(HARD_IAC_CORE_TOKENS)]),
  }),
  Object.freeze({
    id: "azure-manifest-files",
    include: AZURE_MANIFEST_PATTERNS,
  }),
  Object.freeze({
    id: "azure-iac-dir-paths",
    include: Object.freeze([AZURE_IAC_DIR_PATTERN]),
    requireAll: Object.freeze([AZURE_TOKEN_PATTERN]),
  }),
  Object.freeze({
    id: "azure-iac-cloud-deploy",
    include: AZURE_IAC_CLOUD_DEPLOY_PATTERNS,
    requireAll: Object.freeze([AZURE_TOKEN_PATTERN]),
    exclude: DEVELOPER_DOTFILE_OR_CLI_EXTENSION_EXCLUSIONS,
  }),
]);

const HARD_BILLING_INFRA_MATCHER: PathMatcher = createPathMatcher(HARD_BILLING_INFRA_RULES);

export function isHardBillingInfraPath(filename: string): boolean {
  return HARD_BILLING_INFRA_MATCHER.test(filename);
}

export const BILLING_PATH_MATCHER_RULES: readonly PathMatcherRule[] = Object.freeze([
  Object.freeze({
    id: "billing-core-tokens",
    include: Object.freeze([compilePathTokenPattern(BILLING_CORE_TOKENS)]),
  }),
  ...HARD_BILLING_INFRA_RULES,
]);

export const BILLING_PATH_PATTERN: PathMatcher = createPathMatcher(BILLING_PATH_MATCHER_RULES);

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

const BASE_ROUTINE_EXCLUSIONS: readonly RegExp[] = Object.freeze([
  ...NEVER_SKIP_SPEC_PATTERNS,
  ...PROTECTED_FROM_ROUTINE_EXCLUSION_PATTERNS,
]);

const GUARDRAILS_OR_SECURITY_PLUGIN_EXCLUSIONS: readonly RegExp[] = Object.freeze([
  ...BASE_ROUTINE_EXCLUSIONS,
  /^plugins\/[^/]*guardrails?[^/]*\//iu,
  /(?:^|\/)guardrails?(?:\/|$)/iu,
  SECURITY_PATH_PATTERN,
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

const ROUTINE_PLUGIN_REFERENCE_PATTERNS: readonly RegExp[] = Object.freeze([
  /^plugins\/[^/]+\/skills\/[^/]+\/reference\/(?:[^/]+\/)*[^/]+\.(?:md|mdx|txt)$/iu,
  /^plugins\/[^/]+\/reference\/(?:[^/]+\/)*[^/]+\.(?:md|mdx|txt)$/iu,
]);

export const ROUTINE_PATH_MATCHER_RULES: readonly PathMatcherRule[] = Object.freeze([
  Object.freeze({
    id: "routine-docs-and-tests",
    include: ROUTINE_DOC_OR_TEST_PATTERNS,
    exclude: BASE_ROUTINE_EXCLUSIONS,
  }),
  Object.freeze({
    id: "routine-plugin-skill-reference-docs",
    include: ROUTINE_PLUGIN_REFERENCE_PATTERNS,
    exclude: GUARDRAILS_OR_SECURITY_PLUGIN_EXCLUSIONS,
  }),
]);

export const ROUTINE_PATH_MATCHER: PathMatcher = createPathMatcher(ROUTINE_PATH_MATCHER_RULES);

export function isRoutineDocOrTestPath(
  filename: string,
  matcher: PathMatcher = ROUTINE_PATH_MATCHER,
): boolean {
  if (!isCleanRepoRelativePath(filename)) {
    return false;
  }
  return matcher.test(filename);
}
