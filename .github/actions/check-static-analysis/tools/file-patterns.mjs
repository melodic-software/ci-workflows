export const SKIP_DIRS_PATTERN =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__|__pycache__|\.venv|\.git)\//u;
export const LOCKFILE_PATTERN =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.mod|go\.sum|uv\.lock|poetry\.lock|requirements[^/]*\.txt|packages\.lock\.json|Cargo\.lock|Gemfile\.lock|composer\.lock|pom\.xml|build\.gradle(?:\.kts)?)$/u;
export const JS_TS_PATTERN = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/u;
export const AST_GREP_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx|pyi?|go|cs|sh|bash)$/u;
export const TY_PATTERN = /\.pyi?$/u;
export const RUFF_PATTERN = /\.(?:pyi?|ipynb)$/u;
export const GO_PATTERN = /\.go$/u;
export const GO_MODULE_PATTERN = /(?:^|\/)go\.(?:mod|sum)$/u;
export const DOCKERFILE_PATTERN = /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|[^/]+\.[Dd]ockerfile)$/u;
export const YAML_PATTERN = /\.ya?ml$/u;
export const TOML_PATTERN = /\.toml$/u;
export const GDSCRIPT_PATTERN = /\.gd$/u;
export const SQL_PATTERN = /\.sql$/u;
export const JQ_PATTERN = /\.jq$/u;
export const GLTF_PATTERN = /\.(?:glb|gltf)$/u;
