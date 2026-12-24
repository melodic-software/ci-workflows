// @ts-check
import fsNode from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";

import { withoutCommands } from "../check-static-analysis/tools/step-log.mjs";
import { chooseScanScope, isSettingsFile } from "./scan-scope.mjs";

const ROOT_OPTIONS_FILES = [".markdownlint-cli2.jsonc", ".markdownlint-cli2.yaml"];
const DISALLOWED_DYNAMIC_CONFIGS = [
  ".markdownlint-cli2.cjs",
  ".markdownlint-cli2.mjs",
  ".markdownlint.cjs",
  ".markdownlint.mjs",
];

function writeStdout(message) {
  process.stdout.write(`${message}\n`);
}

function writeStderr(message) {
  process.stderr.write(`${message}\n`);
}

function makeVirtualRootFs(cwd, targetPath, mergedContent) {
  return {
    ...fsNode,
    promises: {
      ...fsNode.promises,
      readFile(filePath, ...rest) {
        if (typeof filePath === "string" && path.resolve(cwd, filePath) === targetPath) {
          return Promise.resolve(mergedContent);
        }
        return fsNode.promises.readFile(filePath, ...rest);
      },
    },
  };
}

function hideUnchangedFiles(fs, cwd, changedFiles) {
  const isVisible = (file, entry) =>
    entry.isDirectory() ||
    isSettingsFile(path.basename(file)) ||
    changedFiles.has(path.relative(cwd, file));
  const hideFrom = (stat) => (file, callback) =>
    stat(file, (error, stats) => {
      if (error || isVisible(file, stats)) callback(error, stats);
      else callback(Object.assign(new Error(`${file} is unchanged`), { code: "ENOENT" }));
    });
  return {
    ...fs,
    lstat: hideFrom(fs.lstat),
    readdir(dir, options, callback) {
      return fs.readdir(dir, options, (error, entries) =>
        callback(
          error,
          options.withFileTypes
            ? entries?.filter((entry) => isVisible(path.join(dir, entry.name), entry))
            : entries,
        ),
      );
    },
  };
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, fs?: typeof fsNode }} [opts]
 * @returns {string}
 */
export function findMarkdownlintCli2Dir({ env = process.env, fs = fsNode } = {}) {
  if (env.MARKDOWNLINT_CLI2_PKG_DIR) {
    return path.resolve(env.MARKDOWNLINT_CLI2_PKG_DIR);
  }
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "markdownlint-cli2");
    if (!fs.existsSync(candidate)) continue;
    const pkgDir = path.dirname(fs.realpathSync(candidate));
    if (fs.existsSync(path.join(pkgDir, "markdownlint-cli2.mjs"))) {
      return pkgDir;
    }
  }
  throw new Error("markdownlint-cli2 package not found on PATH");
}

/**
 * @param {string[]} argv
 * @returns {{ configPath: string, mergesOverrides: boolean, baseRef: string, globs: string[] }}
 */
export function parseArgs(argv) {
  const { values, positionals } = parseNodeArgs({
    args: argv,
    options: {
      config: { type: "string" },
      "merge-overrides": { type: "boolean", default: false },
      "base-ref": { type: "string", default: "" },
    },
    allowPositionals: true,
  });
  if (!values.config) {
    throw new Error("missing required --config <path>");
  }
  return {
    configPath: values.config,
    mergesOverrides: values["merge-overrides"],
    baseRef: values["base-ref"],
    globs: positionals,
  };
}

async function readMergedRoot({ cwd, configPath, pkgDir }) {
  const parserOf = async (file) =>
    (await import(pathToFileURL(path.join(pkgDir, "parsers", file)).href)).default;
  const jsoncParse = await parserOf("jsonc-parse.mjs");
  const yamlParse = await parserOf("yaml-parse.mjs");
  const standardsOptions = jsoncParse(await fsNode.promises.readFile(configPath, "utf8"));
  const standardsOverrides = Array.isArray(standardsOptions?.overrides)
    ? standardsOptions.overrides
    : [];
  const rootName = ROOT_OPTIONS_FILES.find((name) => fsNode.existsSync(path.join(cwd, name)));
  if (standardsOverrides.length === 0 || !rootName) return undefined;
  const rootPath = path.resolve(cwd, rootName);
  const raw = await fsNode.promises.readFile(rootPath, "utf8");
  const parsed = rootName === ".markdownlint-cli2.jsonc" ? jsoncParse(raw) : yamlParse(raw);
  if (!Array.isArray(parsed?.overrides)) return undefined;
  // markdownlint-cli2 applies overrides first-match-wins, so repo overrides come first:
  // https://github.com/DavidAnson/markdownlint-cli2#markdownlint-cli2jsonc
  const overrides = [...parsed.overrides, ...standardsOverrides];
  return { rootPath, content: JSON.stringify({ ...parsed, overrides }) };
}

/**
 * @param {{ configPath: string, globs: string[], mergesOverrides?: boolean, baseRef?: string, cwd?: string, pkgDir?: string, logMessage?: (msg: string) => void, logError?: (msg: string) => void }} opts
 * @returns {Promise<number>}
 */
export async function runMarkdownlint({
  configPath,
  globs,
  mergesOverrides = false,
  baseRef = "",
  cwd = process.cwd(),
  pkgDir = findMarkdownlintCli2Dir(),
  logMessage = writeStdout,
  logError = writeStderr,
}) {
  const { main: markdownlintCli2 } = await import(
    pathToFileURL(path.join(pkgDir, "markdownlint-cli2.mjs")).href
  );
  const disallowedConfig = DISALLOWED_DYNAMIC_CONFIGS.find((name) =>
    fsNode.existsSync(path.join(cwd, name)),
  );
  if (disallowedConfig) {
    throw new Error(
      `markdownlint: refusing executable dynamic config ${disallowedConfig}; use declarative .jsonc or .yaml`,
    );
  }

  const merged = mergesOverrides ? await readMergedRoot({ cwd, configPath, pkgDir }) : undefined;
  const mergedFs = merged ? makeVirtualRootFs(cwd, merged.rootPath, merged.content) : fsNode;
  const scope = baseRef ? chooseScanScope({ cwd, baseRef, configPath }) : {};
  if (scope.description) logMessage(withoutCommands(`markdownlint: ${scope.description}`));

  return markdownlintCli2({
    argv: ["--config", configPath, ...globs],
    directory: cwd,
    logMessage,
    logError,
    allowStdin: true,
    fs: scope.changedFiles ? hideUnchangedFiles(mergedFs, cwd, scope.changedFiles) : mergedFs,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(fsNode.realpathSync(process.argv[1])).href
) {
  try {
    process.exitCode = await runMarkdownlint(parseArgs(process.argv.slice(2)));
  } catch (error) {
    writeStderr(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 2;
  }
}
