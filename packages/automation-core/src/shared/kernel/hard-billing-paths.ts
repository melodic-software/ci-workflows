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

export const HARD_BILLING_INFRA_RULES: readonly PathMatcherRule[] = Object.freeze([
  Object.freeze({
    id: "iac-template-extensions",
    include: Object.freeze([
      /\.[Tt][Ff](?:[Vv][Aa][Rr][Ss]|\.[Jj][Ss][Oo][Nn])?$/u,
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
