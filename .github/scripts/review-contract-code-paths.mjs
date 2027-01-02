import path from "node:path";

const OWN_DIRECTORY = "import.meta.dirname";
const OWN_FILE_DIRECTORY_RE =
  /(?:path\.)?\bdirname\(\s*(?:__filename|import\.meta\.filename|fileURLToPath\(\s*import\.meta\.url\s*\))\s*\)/gu;
const URL_PATH_RE =
  /fileURLToPath\(\s*new URL\(\s*(["'][^"']+["'])\s*,\s*import\.meta\.url\s*,?\s*\)\s*,?\s*\)/gu;
const MODULE_URL_RE = /new URL\(\s*["']\.\.?\/[^"']+["'],\s*import\.meta\.url\s*,?\s*\)/gu;
const ENTRY_POINT_RE =
  /\bimport\.meta\.url\s*===|===\s*(?:fs\.realpathSync\()?fileURLToPath\(\s*import\.meta\.url\s*\)/gu;
const CREATE_REQUIRE_RE = /\bcreateRequire\(\s*import\.meta\.url\s*\)/gu;
const OWN_LOCATION = String.raw`(?:\b__(?:dirname|filename)\b|\bimport\.meta\.(?:dirname|filename|url)\b)`;
const OWN_LOCATION_RE = new RegExp(OWN_LOCATION, "u");
const OWN_LOCATION_USE_RE = new RegExp(`.{0,40}${OWN_LOCATION}`, "u");
const DIRECTORY = String.raw`(__dirname|import\.meta\.dirname|[A-Za-z_]\w*)`;
const JOIN = String.raw`(?:path\.(?:posix\.)?)?\b(?:join|resolve)\(\s*${DIRECTORY}((?:\s*,\s*["'][^"']+["'])*)\s*,?\s*`;
const JOIN_RE = new RegExp(String.raw`(?<![\w.])${JOIN}(\)?)`, "gu");
const JOINED_CONSTANT_RE = new RegExp(String.raw`\bconst\s+(\w+)\s*=\s*${JOIN}\)\s*;`, "gu");
const SAME_CONSTANT_RE = /\bconst\s+(\w+)\s*=\s*(__dirname|import\.meta\.dirname)\s*;/gu;
const TEMPLATE_RE = /\$\{(import\.meta\.dirname|\w+)\}(\/(?:\$\{[^}]*\}|[^`"'\s$])*)/gu;

const segmentsOf = (list) => [...list.matchAll(/["']([^"']+)["']/gu)].map(([, text]) => text);

function normalize(source) {
  return source
    .replaceAll(OWN_FILE_DIRECTORY_RE, OWN_DIRECTORY)
    .replaceAll(URL_PATH_RE, `path.join(${OWN_DIRECTORY}, $1)`);
}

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
  const paths = [...joined, ...templates];
  const rest = [
    ...paths.map(({ reference }) => reference),
    SAME_CONSTANT_RE,
    MODULE_URL_RE,
    ENTRY_POINT_RE,
    CREATE_REQUIRE_RE,
  ].reduce((left, followed) => left.replaceAll(followed, " "), text);
  const unfollowed = OWN_LOCATION_RE.test(rest)
    ? OWN_LOCATION_USE_RE.exec(rest)[0].trim()
    : undefined;
  return { paths, unfollowed };
}
