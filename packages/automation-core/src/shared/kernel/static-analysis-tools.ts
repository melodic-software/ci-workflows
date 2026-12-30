interface StaticAnalysisToolRecord {
  readonly job: "checks" | "repo-code";
  readonly judges: "files" | "repository";
  readonly readsStandards: boolean;
}

export const STATIC_ANALYSIS_TOOL_REGISTRY = {
  "osv-scanner": { job: "checks", judges: "repository", readsStandards: false },
  biome: { job: "repo-code", judges: "files", readsStandards: true },
  ruff: { job: "repo-code", judges: "files", readsStandards: true },
  golangci: { job: "repo-code", judges: "repository", readsStandards: true },
  knip: { job: "repo-code", judges: "repository", readsStandards: false },
  "ast-grep": { job: "repo-code", judges: "files", readsStandards: true },
  ty: { job: "repo-code", judges: "files", readsStandards: true },
  hadolint: { job: "repo-code", judges: "files", readsStandards: true },
  yamllint: { job: "repo-code", judges: "files", readsStandards: true },
  tombi: { job: "repo-code", judges: "files", readsStandards: false },
  gdscript: { job: "repo-code", judges: "files", readsStandards: false },
  sqruff: { job: "repo-code", judges: "files", readsStandards: true },
  jq: { job: "repo-code", judges: "files", readsStandards: false },
  gltf: { job: "repo-code", judges: "files", readsStandards: false },
} as const satisfies Readonly<Record<string, StaticAnalysisToolRecord>>;

export type StaticAnalysisTool = keyof typeof STATIC_ANALYSIS_TOOL_REGISTRY;

export const STATIC_ANALYSIS_TOOLS = Object.freeze(
  Object.keys(STATIC_ANALYSIS_TOOL_REGISTRY) as StaticAnalysisTool[],
);

const toolsWhere = (matches: (record: StaticAnalysisToolRecord) => boolean) =>
  Object.freeze(
    STATIC_ANALYSIS_TOOLS.filter((tool) => matches(STATIC_ANALYSIS_TOOL_REGISTRY[tool])),
  );

export const FILE_SCOPED_STATIC_ANALYSIS_TOOLS = toolsWhere(({ judges }) => judges === "files");
export const REPO_CODE_STATIC_ANALYSIS_TOOLS = toolsWhere(({ job }) => job === "repo-code");
export const STANDARDS_READING_STATIC_ANALYSIS_TOOLS = toolsWhere(
  ({ readsStandards }) => readsStandards,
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
