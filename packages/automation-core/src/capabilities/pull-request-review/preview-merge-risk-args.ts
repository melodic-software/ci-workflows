export interface PreviewMergeRiskOptions {
  readonly files: readonly string[];
  readonly baseRef?: string | undefined;
  readonly staged: boolean;
  readonly repoDir: string;
  readonly configPath?: string | undefined;
  readonly escalateOnOverride?: readonly string[] | undefined;
  readonly json: boolean;
  readonly failOnHold: boolean;
  readonly help: boolean;
}

interface MutableCliState {
  files: string[];
  baseRef?: string | undefined;
  staged: boolean;
  repoDir: string;
  configPath?: string | undefined;
  escalateOnOverride?: readonly string[] | undefined;
  json: boolean;
  failOnHold: boolean;
  help: boolean;
}

function splitCsv(raw: string): readonly string[] {
  return Object.freeze(
    raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function readNextArg(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value === "") throw new Error(`Missing value for ${flag}`);
  return value;
}

function applyFlagOption(
  arg: string,
  argv: readonly string[],
  index: number,
  state: MutableCliState,
): number {
  const eq = arg.indexOf("=");
  const key = eq === -1 ? arg : arg.slice(0, eq);
  const readVal = () => (eq === -1 ? readNextArg(argv, index, key) : arg.slice(eq + 1));
  const step = eq === -1 ? 2 : 1;

  if (key === "-h" || key === "--help") {
    state.help = true;
    return index + 1;
  }
  if (key === "--json") {
    state.json = true;
    return index + 1;
  }
  if (key === "--staged") {
    state.staged = true;
    return index + 1;
  }
  if (key === "--fail-on-hold") {
    state.failOnHold = true;
    return index + 1;
  }
  if (key === "--base") {
    state.baseRef = readVal();
    return index + step;
  }
  if (key === "--repo" || key === "--cwd") {
    state.repoDir = readVal();
    return index + step;
  }
  if (key === "--config") {
    state.configPath = readVal();
    return index + step;
  }
  if (key === "--escalate-on") {
    state.escalateOnOverride = splitCsv(readVal());
    return index + step;
  }
  throw new Error(`Unknown option: ${arg}`);
}

export function parsePreviewMergeRiskArgs(
  argv: readonly string[],
  defaultRepoDir: string,
): PreviewMergeRiskOptions {
  const state: MutableCliState = {
    files: [],
    staged: false,
    repoDir: defaultRepoDir,
    json: false,
    failOnHold: false,
    help: false,
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      state.files.push(...argv.slice(i + 1).filter(Boolean));
      break;
    }
    if (arg.startsWith("-")) {
      i = applyFlagOption(arg, argv, i, state);
      continue;
    }
    if (arg.trim() !== "") state.files.push(arg.trim());
    i += 1;
  }

  if (state.staged && state.baseRef !== undefined) {
    throw new Error("Cannot combine --staged and --base");
  }
  if (state.files.length > 0 && (state.staged || state.baseRef !== undefined)) {
    throw new Error("Cannot combine explicit file arguments with --base or --staged");
  }

  return Object.freeze({ ...state, files: Object.freeze(state.files) });
}

export const PREVIEW_MERGE_RISK_USAGE = [
  "Usage: preview-merge-risk [options] [files...]",
  "",
  "Evaluate deterministic merge-risk signals, HOLD_PATH_FLOOR, and escalateOn holds locally.",
  "",
  "Options:",
  "  --base <ref>          Diff against <ref>...HEAD (default when no files/--staged given: origin/main)",
  "  --staged              Inspect staged git index changes",
  "  --repo, --cwd <dir>   Target repository directory (default: current working directory)",
  "  --config <path>       Explicit automation.json path (auto-discovers automation.json / .github/automation.json)",
  "  --escalate-on <csv>   Comma-separated escalateOn signal IDs overriding config",
  "  --json                Emit machine-readable JSON output",
  "  --fail-on-hold        Exit with code 2 when deterministic merge-risk would hold",
  "  -h, --help            Show this usage text",
].join("\n");
