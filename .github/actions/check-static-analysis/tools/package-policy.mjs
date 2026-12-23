/**
 * The rules a package's `package.json` and `package-lock.json` must pass before
 * `package-deps.mjs` installs from them: registry version ranges, dist-tags and `npm:`
 * aliases only, no fetch-redirecting manifest fields, and every locked package a public
 * npm registry tarball with a sha512 integrity hash at a plain `node_modules` path.
 */

const REGISTRY_TARBALL_PREFIX = "https://registry.npmjs.org/";
const INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const LOCK_SEGMENT = String.raw`(?:@[^/\\:]+\/)?(?!\.\.?(?:\/|$))[^/\\:]+`;
const WORKSPACE_SEGMENT = String.raw`(?!(?:\.\.?|node_modules)(?:\/|$))[^/\\:]+`;
const LOCK_KEY_PATTERN = new RegExp(
  String.raw`^node_modules\/${LOCK_SEGMENT}(?:\/node_modules\/${LOCK_SEGMENT})*$`,
  "u",
);
const WORKSPACE_DIR_PATTERN = new RegExp(
  String.raw`^${WORKSPACE_SEGMENT}(?:\/${WORKSPACE_SEGMENT})*$`,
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
const REFUSED_FIELDS = ["bundleDependencies", "bundledDependencies"];
const ROOT_FIELDS = ["overrides", "workspaces"];

function isRegistrySpec(spec) {
  return (
    typeof spec === "string" &&
    !TARBALL_SPEC_PATTERN.test(spec) &&
    (RANGE_PATTERN.test(spec) || ALIAS_PATTERN.test(spec))
  );
}

function overrideProblem(overrides, label) {
  if (typeof overrides !== "object" || overrides === null) {
    return `${label} is not an object`;
  }
  for (const [name, value] of Object.entries(overrides)) {
    const nested = `${label}.${name}`;
    if (isRegistrySpec(value)) continue;
    if (typeof value !== "object" || value === null) {
      return `${nested} is not a registry version range`;
    }
    const problem = overrideProblem(value, nested);
    if (problem) return problem;
  }
  return "";
}

function linkedWorkspaces(packages) {
  return new Set(
    Object.values(packages)
      .filter(
        (entry) =>
          entry?.link &&
          WORKSPACE_DIR_PATTERN.test(entry.resolved) &&
          Object.hasOwn(packages, entry.resolved),
      )
      .map((entry) => entry.resolved),
  );
}

function withoutWorkspace(key, workspaces) {
  const workspace = [...workspaces].find((dir) => key.startsWith(`${dir}/`));
  return workspace === undefined ? key : key.slice(workspace.length + 1);
}

export function mayDeclareDependencies(manifestText) {
  try {
    const manifest = JSON.parse(manifestText);
    return DEPENDENCY_FIELDS.some(
      (field) => Object.keys(manifest[field] ?? {}).length > 0,
    );
  } catch {
    return true;
  }
}

function lockedPackages(lockText) {
  try {
    return Object.entries(JSON.parse(lockText).packages);
  } catch {
    return [];
  }
}

export function packagesChangedInLock(baseLockText, headLockText) {
  const inBase = new Map(lockedPackages(baseLockText));
  return lockedPackages(headLockText).flatMap(([key, entry]) => {
    const name = key.replace(/^node_modules\//u, "");
    const isChanged =
      LOCK_KEY_PATTERN.test(key) &&
      DEPENDENCY_NAME_PATTERN.test(name) &&
      !entry?.link &&
      entry?.version !== inBase.get(key)?.version;
    if (!isChanged) return [];
    const { version, bin, peerDependencies, peerDependenciesMeta } =
      Object(entry);
    return [{ name, version, bin, peerDependencies, peerDependenciesMeta }];
  });
}

/**
 * Why `lockText` cannot be installed under this policy, or `""` when every locked package
 * resolves to a public npm registry tarball with a sha512 integrity hash and every
 * dependency it records is a registry version range, dist-tag or `npm:` alias.
 * @param {string} lockText
 * @param {{ readonly allowRootFields?: boolean }} [options]
 */
export function lockfileProblem(lockText, { allowRootFields = false } = {}) {
  let lock;
  try {
    lock = JSON.parse(lockText);
  } catch {
    return "package-lock.json is not valid JSON";
  }
  if (!lock || typeof lock.packages !== "object" || lock.packages === null) {
    return "package-lock.json has no packages map (lockfileVersion 2 or later is needed)";
  }
  const workspaces = allowRootFields
    ? linkedWorkspaces(lock.packages)
    : new Set();
  for (const [key, entry] of Object.entries(lock.packages)) {
    const specs = dependencySpecProblem(entry, `${key || "root"} `);
    if (specs) return specs;
    if (key === "" || workspaces.has(key)) continue;
    if (!LOCK_KEY_PATTERN.test(withoutWorkspace(key, workspaces))) {
      return `${key} is not a node_modules path`;
    }
    if (entry?.link && workspaces.has(entry.resolved)) continue;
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
      if (!isRegistrySpec(spec)) {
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
 * @param {{ readonly allowRootFields?: boolean }} [options]
 */
export function manifestProblem(
  manifestText,
  { allowRootFields = false } = {},
) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return "package.json is not valid JSON";
  }
  if (!manifest || typeof manifest !== "object") {
    return "package.json is not an object";
  }
  const refused = allowRootFields
    ? REFUSED_FIELDS
    : [...ROOT_FIELDS, ...REFUSED_FIELDS];
  for (const field of refused) {
    if (manifest[field] !== undefined) return `package.json sets ${field}`;
  }
  if (manifest.overrides !== undefined) {
    const problem = overrideProblem(manifest.overrides, "overrides");
    if (problem) return problem;
  }
  return dependencySpecProblem(manifest, "");
}
