import path from "node:path";

const OWN_DIRECTORY = "import.meta.dirname";
const URL_DIRECTORY_RE = /path\.dirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\)/gu;
const URL_PATH_RE =
  /fileURLToPath\(\s*new URL\(\s*(["'][^"']+["'])\s*,\s*import\.meta\.url\s*,?\s*\)\s*,?\s*\)/gu;
const DIRECTORY_VARIABLE_RE = /\blet\s+\w+\s*=\s*(?:__dirname|import\.meta\.dirname)\b/u;
const DIRECTORY = String.raw`(__dirname|import\.meta\.dirname|[A-Za-z_]\w*)`;
const JOIN = String.raw`path\.(?:join|resolve)\(\s*${DIRECTORY}((?:\s*,\s*["'][^"']+["'])*)\s*,?\s*`;
const JOIN_RE = new RegExp(String.raw`(?<![\w.])${JOIN}(\)?)`, "gu");
const JOINED_CONSTANT_RE = new RegExp(String.raw`\bconst\s+(\w+)\s*=\s*${JOIN}\)\s*;`, "gu");
const SAME_CONSTANT_RE = /\bconst\s+(\w+)\s*=\s*(__dirname|import\.meta\.dirname)\s*;/gu;
const TEMPLATE_RE = /\$\{(\w+)\}(\/(?:\$\{[^}]*\}|[^`"'\s$])*)/gu;

const segmentsOf = (list) => [...list.matchAll(/["']([^"']+)["']/gu)].map(([, text]) => text);

function normalize(source) {
  return source
    .replaceAll(URL_DIRECTORY_RE, OWN_DIRECTORY)
    .replaceAll(URL_PATH_RE, `path.join(${OWN_DIRECTORY}, $1)`);
}

/** Lists the constants of a module that hold a path below or above the module's own directory. */
export function findPathConstants(moduleDir, source, imported = new Map()) {
  const text = normalize(source);
  const known = new Map([...imported, ["__dirname", moduleDir], [OWN_DIRECTORY, moduleDir]]);
  for (const [, name, base] of text.matchAll(SAME_CONSTANT_RE)) known.set(name, known.get(base));
  for (let size = -1; size !== known.size; ) {
    size = known.size;
    for (const [, name, base, list] of text.matchAll(JOINED_CONSTANT_RE)) {
      if (known.has(base)) known.set(name, path.resolve(known.get(base), ...segmentsOf(list)));
    }
  }
  return known;
}

/** Lists the paths that a module builds from its own directory or from such a constant. */
export function findModulePaths(source, constants) {
  const text = normalize(source);
  const joined = [...text.matchAll(JOIN_RE)]
    .filter(([, base]) => constants.has(base))
    .map(([reference, base, list, close]) => ({
      reference,
      target: path.resolve(constants.get(base), ...segmentsOf(list)),
      isComplete: close !== "",
    }));
  const templates = [...text.matchAll(TEMPLATE_RE)]
    .filter(([, base]) => constants.has(base))
    .map(([reference, base, suffix]) => ({
      reference,
      target: path.join(constants.get(base), suffix.split("$")[0]),
      isComplete: !suffix.includes("$"),
    }));
  return {
    paths: [...joined, ...templates],
    directoryVariable: DIRECTORY_VARIABLE_RE.exec(text)?.[0],
  };
}
