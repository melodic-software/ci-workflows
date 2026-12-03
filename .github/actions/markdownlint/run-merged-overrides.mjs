// @ts-check
import fsNode from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT_OPTIONS_FILES = [
  ".markdownlint-cli2.jsonc",
  ".markdownlint-cli2.yaml",
  ".markdownlint-cli2.cjs",
  ".markdownlint-cli2.mjs",
];

function writeStdout(message) {
  process.stdout.write(`${message}\n`);
}

function writeStderr(message) {
  process.stderr.write(`${message}\n`);
}

function isJsonSafe(value) {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonSafe);
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(value).every(isJsonSafe);
  }
  return false;
}

function makeVirtualRootFs(cwd, targetPath, mergedContent, synthesizeAccess) {
  return {
    ...fsNode,
    promises: {
      ...fsNode.promises,
      ...(synthesizeAccess
        ? {
            access(filePath, ...rest) {
              if (
                typeof filePath === "string" &&
                path.resolve(cwd, filePath) === targetPath
              ) {
                return Promise.resolve();
              }
              return fsNode.promises.access(filePath, ...rest);
            },
          }
        : {}),
      readFile(filePath, ...rest) {
        if (
          typeof filePath === "string" &&
          path.resolve(cwd, filePath) === targetPath
        ) {
          return Promise.resolve(mergedContent);
        }
        return fsNode.promises.readFile(filePath, ...rest);
      },
    },
  };
}

/**
 * Resolve the markdownlint-cli2 package directory from an explicit override or PATH.
 * @param {{ env?: NodeJS.ProcessEnv, fs?: typeof fsNode }} [opts]
 * @returns {string}
 */
export function findMarkdownlintCli2Dir({
  env = process.env,
  fs = fsNode,
} = {}) {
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
 * Parse CLI arguments: --config <standards-config> -- <globs...>
 * @param {string[]} argv
 * @returns {{ configPath: string, globs: string[] }}
 */
export function parseArgs(argv) {
  let configPath = "";
  const globs = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      globs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--config") {
      configPath = argv[i + 1] ?? "";
      i += 1;
      continue;
    }
    globs.push(arg);
  }
  if (!configPath) {
    throw new Error("missing required --config <path>");
  }
  return { configPath, globs };
}

/**
 * Run markdownlint-cli2 with standards' overrides preserved behind any root config's overrides.
 * @param {{ configPath: string, globs: string[], cwd?: string, pkgDir?: string, logMessage?: (msg: string) => void, logError?: (msg: string) => void }} opts
 * @returns {Promise<number>}
 */
export async function runMergedOverrides({
  configPath,
  globs,
  cwd = process.cwd(),
  pkgDir = findMarkdownlintCli2Dir(),
  logMessage = writeStdout,
  logError = writeStderr,
}) {
  const { main: markdownlintCli2 } = await import(
    pathToFileURL(path.join(pkgDir, "markdownlint-cli2.mjs")).href
  );
  const { default: jsoncParse } = await import(
    pathToFileURL(path.join(pkgDir, "parsers", "jsonc-parse.mjs")).href
  );
  const { default: yamlParse } = await import(
    pathToFileURL(path.join(pkgDir, "parsers", "yaml-parse.mjs")).href
  );

  const standardsText = await fsNode.promises.readFile(configPath, "utf8");
  const standardsOptions = jsoncParse(standardsText);
  const standardsOverrides = Array.isArray(standardsOptions?.overrides)
    ? standardsOptions.overrides
    : [];

  let customFs;

  if (standardsOverrides.length > 0) {
    const rootName = ROOT_OPTIONS_FILES.find((name) =>
      fsNode.existsSync(path.join(cwd, name)),
    );
    if (rootName) {
      const rootConfigPath = path.resolve(cwd, rootName);
      if (
        rootName === ".markdownlint-cli2.jsonc" ||
        rootName === ".markdownlint-cli2.yaml"
      ) {
        const raw = await fsNode.promises.readFile(rootConfigPath, "utf8");
        const parsed =
          rootName === ".markdownlint-cli2.jsonc"
            ? jsoncParse(raw)
            : yamlParse(raw);
        if (
          parsed &&
          typeof parsed === "object" &&
          Array.isArray(parsed.overrides)
        ) {
          // markdownlint-cli2 applies overrides first-match-wins, so repo overrides come first:
          // https://github.com/DavidAnson/markdownlint-cli2#markdownlint-cli2jsonc
          const mergedContent = JSON.stringify({
            ...parsed,
            overrides: [...parsed.overrides, ...standardsOverrides],
          });
          customFs = makeVirtualRootFs(
            cwd,
            rootConfigPath,
            mergedContent,
            false,
          );
        }
      } else {
        const mod = await import(pathToFileURL(rootConfigPath).href);
        const rootOptions = mod?.default ?? mod;
        if (
          rootOptions &&
          typeof rootOptions === "object" &&
          Array.isArray(rootOptions.overrides)
        ) {
          if (!isJsonSafe(rootOptions)) {
            logError(
              `::warning::markdownlint: cannot merge standards overrides into root ${rootName} because it exports non-JSON values; falling back to default config loading`,
            );
          } else {
            // markdownlint-cli2 probes .markdownlint-cli2.jsonc before .cjs/.mjs, scoping the merge to root:
            // https://github.com/DavidAnson/markdownlint-cli2#configuration
            const mergedContent = JSON.stringify({
              ...rootOptions,
              overrides: [...rootOptions.overrides, ...standardsOverrides],
            });
            customFs = makeVirtualRootFs(
              cwd,
              path.resolve(cwd, ".markdownlint-cli2.jsonc"),
              mergedContent,
              true,
            );
          }
        }
      }
    }
  }

  return markdownlintCli2({
    argv: ["--config", configPath, ...globs],
    directory: cwd,
    logMessage,
    logError,
    allowStdin: true,
    ...(customFs ? { fs: customFs } : {}),
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(fsNode.realpathSync(process.argv[1])).href
) {
  try {
    const { configPath, globs } = parseArgs(process.argv.slice(2));
    process.exitCode = await runMergedOverrides({ configPath, globs });
  } catch (error) {
    writeStderr(
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    process.exitCode = 2;
  }
}
