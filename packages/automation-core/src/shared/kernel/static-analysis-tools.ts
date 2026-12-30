export const LOCKFILE_PATTERN =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.mod|go\.sum|uv\.lock|poetry\.lock|requirements[^/]*\.txt|packages\.lock\.json|Cargo\.lock|Gemfile\.lock|composer\.lock|pom\.xml|build\.gradle(?:\.kts)?)$/u;
export const JS_TS_PATTERN = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/u;

const BIOME_CONFIGURATION = String.raw`(?:^|\/)(?:\.?biome|biome-(?:complexity|strict))\.jsonc?$`;
const BIOME_PATTERN = new RegExp(
  String.raw`(?i:${JS_TS_PATTERN.source}|\.(?:css|html?|jsonc?|ya?ml)$)(?<!${BIOME_CONFIGURATION}|${LOCKFILE_PATTERN.source})`,
  "u",
);

interface StaticAnalysisToolRecord {
  readonly files: RegExp;
  readonly judges: "files" | "repository";
  readonly job: "checks" | "repo-code";
  readonly readsStandards?: true;
  readonly needsUv?: "unless-pinned" | "always";
  readonly concurrencyDomains?: readonly string[];
}

const RECORDS = {
  "osv-scanner": { files: LOCKFILE_PATTERN, judges: "repository", job: "checks" },
  biome: { files: BIOME_PATTERN, judges: "files", job: "repo-code", readsStandards: true },
  ruff: {
    files: /\.(?:pyi?|ipynb)$/u,
    judges: "files",
    job: "repo-code",
    readsStandards: true,
    needsUv: "unless-pinned",
  },
  complexipy: {
    files: /\.pyi?$/u,
    judges: "files",
    job: "repo-code",
    readsStandards: true,
    needsUv: "unless-pinned",
    concurrencyDomains: ["python"],
  },
  golangci: {
    files: /\.go$|(?:^|\/)go\.(?:mod|sum)$/u,
    judges: "repository",
    job: "repo-code",
    readsStandards: true,
    concurrencyDomains: ["go", "yaml"],
  },
  knip: { files: JS_TS_PATTERN, judges: "repository", job: "repo-code" },
  "ast-grep": {
    files:
      /\.(?:[cm]?[jt]s|[jt]sx|pyi?|go|cs|sh|bash)$|(?:^|\/)\.github\/(?:workflows\/[^/]+|actions\/(?:.+\/)?action)\.ya?ml$/u,
    judges: "files",
    job: "repo-code",
    readsStandards: true,
    concurrencyDomains: ["js-ts", "python", "go", "csharp", "shell", "yaml"],
  },
  ty: {
    files: /\.pyi?$/u,
    judges: "files",
    job: "repo-code",
    readsStandards: true,
    needsUv: "always",
  },
  hadolint: {
    files: /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|[^/]+\.[Dd]ockerfile)$/u,
    judges: "files",
    job: "repo-code",
    readsStandards: true,
    concurrencyDomains: ["dockerfile"],
  },
  yamllint: {
    files: /\.ya?ml$/u,
    judges: "files",
    job: "repo-code",
    readsStandards: true,
    needsUv: "unless-pinned",
    concurrencyDomains: ["yaml"],
  },
  tombi: {
    files: /\.toml$/u,
    judges: "files",
    job: "repo-code",
    readsStandards: true,
    needsUv: "unless-pinned",
  },
  gdscript: { files: /\.gd$/u, judges: "files", job: "repo-code", needsUv: "unless-pinned" },
  sqruff: { files: /\.sql$/u, judges: "files", job: "repo-code", readsStandards: true },
  jq: { files: /\.jq$/u, judges: "files", job: "repo-code", concurrencyDomains: ["jq"] },
  gltf: {
    files: /\.(?:glb|gltf)$/u,
    judges: "files",
    job: "repo-code",
    concurrencyDomains: ["gltf"],
  },
} as const satisfies Readonly<Record<string, StaticAnalysisToolRecord>>;

export type StaticAnalysisTool = keyof typeof RECORDS;

export const STATIC_ANALYSIS_TOOL_REGISTRY: Readonly<
  Record<StaticAnalysisTool, StaticAnalysisToolRecord>
> = RECORDS;

export const STATIC_ANALYSIS_TOOLS = Object.freeze(Object.keys(RECORDS) as StaticAnalysisTool[]);

const toolsWhere = (matches: (record: StaticAnalysisToolRecord) => boolean) =>
  Object.freeze(
    STATIC_ANALYSIS_TOOLS.filter((tool) => matches(STATIC_ANALYSIS_TOOL_REGISTRY[tool])),
  );

export const FILE_SCOPED_STATIC_ANALYSIS_TOOLS = toolsWhere(({ judges }) => judges === "files");
export const REPO_CODE_STATIC_ANALYSIS_TOOLS = toolsWhere(({ job }) => job === "repo-code");
export const STANDARDS_READING_STATIC_ANALYSIS_TOOLS = toolsWhere(
  ({ readsStandards }) => readsStandards === true,
);

type CamelCase<Name extends string> = Name extends `${infer Head}-${infer Tail}`
  ? `${Head}${Capitalize<CamelCase<Tail>>}`
  : Name;

export type StaticAnalysisToolSetting = CamelCase<StaticAnalysisTool>;

export const STATIC_ANALYSIS_TOOL_SETTINGS = Object.freeze(
  STATIC_ANALYSIS_TOOLS.map(
    (tool) =>
      tool.replaceAll(/-./gu, ([, letter = ""]) =>
        letter.toUpperCase(),
      ) as StaticAnalysisToolSetting,
  ),
);
