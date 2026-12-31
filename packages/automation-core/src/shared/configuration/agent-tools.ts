export const LANGUAGES = [
  "shell",
  "javascript",
  "typescript",
  "python",
  "dotnet",
  "go",
  "powershell",
  "markdown",
  "yaml",
  "rust",
  "dockerfile",
  "toml",
] as const;

export const AGENT_TOOLS = [
  "shfmt",
  "typos",
  "ruff",
  "shellcheck",
  "zip",
  "markdownlint-cli2",
  "pyright",
  "pytest",
  "biome",
  "ast-grep",
  "golangci-lint",
  "osv-scanner",
  "knip",
  "actionlint",
  "zizmor",
  "gitleaks",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
  "gdtoolkit",
  "sqruff",
  "complexipy",
  "check-jsonschema",
  "editorconfig-checker",
] as const;

type Language = (typeof LANGUAGES)[number];
type AgentTool = (typeof AGENT_TOOLS)[number];

const EVERY_REPOSITORY: readonly AgentTool[] = [
  "biome",
  "ast-grep",
  "typos",
  "editorconfig-checker",
  "gitleaks",
  "actionlint",
  "zizmor",
  "check-jsonschema",
  "osv-scanner",
];

const BY_LANGUAGE: Readonly<Record<Language, readonly AgentTool[]>> = {
  shell: ["shellcheck", "shfmt"],
  javascript: ["knip"],
  typescript: ["knip"],
  python: ["ruff", "ty", "complexipy"],
  dotnet: [],
  go: ["golangci-lint"],
  powershell: [],
  markdown: ["markdownlint-cli2"],
  yaml: ["yamllint"],
  rust: [],
  dockerfile: ["hadolint"],
  toml: ["tombi"],
};

export function toolsForLanguages(languages: readonly string[]): readonly string[] {
  const selected = LANGUAGES.filter((language) => languages.includes(language));
  return [...new Set([...EVERY_REPOSITORY, ...selected.flatMap((name) => BY_LANGUAGE[name])])];
}
