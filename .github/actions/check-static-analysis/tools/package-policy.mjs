/**
 * The rules a package's `package.json` and `package-lock.json` must pass before
 * `package-deps.mjs` installs from them: registry version ranges, dist-tags and `npm:`
 * aliases only, no fetch-redirecting manifest fields, and every locked package a public
 * npm registry tarball with a sha512 integrity hash at a plain `node_modules` path.
 */

const REGISTRY_TARBALL_PREFIX = "https://registry.npmjs.org/";
const INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const LOCK_SEGMENT = String.raw`(?:@[^/\\:]+\/)?(?!\.\.?(?:\/|$))[^/\\:]+`;
const LOCK_KEY_PATTERN = new RegExp(
  String.raw`^node_modules\/${LOCK_SEGMENT}(?:\/node_modules\/${LOCK_SEGMENT})*$`,
  "u",
);
const RANGE_PATTERN = /^(?!\.)[\w.+\-*^~<>=| ]*$/u;
const ALIAS_PATTERN =
  /^npm:(?:@[\w.\-~]+\/)?(?!\.)[\w.\-~]+(?:@(?!\.)[\w.+\-*^~<>=| ]*)?$/u;
const DEPENDENCY_NAME_PATTERN = /^(?:@[\w.\-~]+\/)?(?!\.)[\w.\-~]+$/u;
const TARBALL_SPEC_PATTERN = /\.(?:tgz|tar(?:\.gz)?)$/iu;
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const REFUSED_FIELDS = [
  "overrides",
  "bundleDependencies",
  "bundledDependencies",
  "workspaces",
];

/**
 * Why `lockText` cannot be installed under this policy, or `""` when every locked package
 * resolves to a public npm registry tarball with a sha512 integrity hash and every
 * dependency it records is a registry version range, dist-tag or `npm:` alias.
 * @param {string} lockText
 */
export function lockfileProblem(lockText) {
  let lock;
  try {
    lock = JSON.parse(lockText);
  } catch {
    return "package-lock.json is not valid JSON";
  }
  if (!lock || typeof lock.packages !== "object" || lock.packages === null) {
    return "package-lock.json has no packages map (lockfileVersion 2 or later is needed)";
  }
  for (const [key, entry] of Object.entries(lock.packages)) {
    const specs = dependencySpecProblem(entry, `${key || "root"} `);
    if (specs) return specs;
    if (key === "") continue;
    if (!LOCK_KEY_PATTERN.test(key)) {
      return `${key} is not a node_modules path`;
    }
    const resolved = typeof entry?.resolved === "string" ? entry.resolved : "";
    if (
      !resolved.startsWith(REGISTRY_TARBALL_PREFIX) ||
      typeof entry.integrity !== "string" ||
      !INTEGRITY_PATTERN.test(entry.integrity)
    ) {
      return `${key} is not a public npm registry tarball with an integrity hash`;
    }
  }
  return "";
}

/**
 * Why the dependency maps of `holder` (a manifest or a lockfile entry) hold a spec other
 * than a registry version range, dist-tag or `npm:` alias, or `""` when they do not.
 * @param {unknown} holder
 * @param {string} label prefix for the reason
 */
function dependencySpecProblem(holder, label) {
  if (!holder || typeof holder !== "object") return "";
  for (const field of DEPENDENCY_FIELDS) {
    const deps = /** @type {Record<string, unknown>} */ (holder)[field] ?? {};
    if (typeof deps !== "object" || deps === null) {
      return `${label}${field} is not an object`;
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (!DEPENDENCY_NAME_PATTERN.test(name)) {
        return `${label}${field} names a package that is not a valid npm name`;
      }
      if (
        typeof spec !== "string" ||
        TARBALL_SPEC_PATTERN.test(spec) ||
        !(RANGE_PATTERN.test(spec) || ALIAS_PATTERN.test(spec))
      ) {
        return `${label}${field}.${name} is not a registry version range`;
      }
    }
  }
  return "";
}

/**
 * Why `manifestText` cannot be installed under this policy, or `""` when every dependency
 * is a registry version range, dist-tag or `npm:` alias and no field can redirect a fetch.
 * @param {string} manifestText
 */
export function manifestProblem(manifestText) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return "package.json is not valid JSON";
  }
  if (!manifest || typeof manifest !== "object") {
    return "package.json is not an object";
  }
  for (const field of REFUSED_FIELDS) {
    if (manifest[field] !== undefined) return `package.json sets ${field}`;
  }
  return dependencySpecProblem(manifest, "");
}
