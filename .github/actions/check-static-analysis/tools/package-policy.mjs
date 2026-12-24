import path from "node:path";

const REGISTRY_TARBALL_PREFIX = "https://registry.npmjs.org/";
const INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const LOCK_SEGMENT = String.raw`(?:@[^/\\:]+\/)?(?!\.\.?(?:\/|$))[^/\\:]+`;
const PACKAGE_PLACE_PATTERN = /^(?:(?<folder>.+?)\/)?node_modules\/(?<name>.+)$/u;
const WORKSPACE_SEGMENT = String.raw`(?!(?:\.\.?|node_modules)(?:\/|$))[^/\\:]+`;
const LOCK_KEY_PATTERN = new RegExp(
  String.raw`^node_modules\/${LOCK_SEGMENT}(?:\/node_modules\/${LOCK_SEGMENT})*$`,
  "u",
);
const WORKSPACE_DIR_PATTERN = new RegExp(
  String.raw`^${WORKSPACE_SEGMENT}(?:\/${WORKSPACE_SEGMENT})*$`,
  "u",
);
const BUNDLED_KEY_PATTERN = /^(?<around>(?:.*\/)?node_modules\/.+)\/node_modules\/(?<name>.+)$/u;
const RANGE_PATTERN = /^(?!\.)[\w.+\-*^~<>=| ]*$/u;
const ALIAS_PATTERN = /^npm:(?:@[\w.\-~]+\/)?(?!\.)[\w.\-~]+(?:@(?!\.)[\w.+\-*^~<>=| ]*)?$/u;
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
    return ["workspaces", ...DEPENDENCY_FIELDS].some(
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

export function workspacesInLock(lockText) {
  return [...linkedWorkspaces(Object.fromEntries(lockedPackages(lockText)))];
}

const ONLY_ROOT_FOLDER = new Map([[".", "."]]);

export function packagesChangedInLock(
  baseLockText,
  headLockText,
  formerFolders = ONLY_ROOT_FOLDER,
) {
  const inBase = new Map(lockedPackages(baseLockText));
  return lockedPackages(headLockText).flatMap(([key, entry]) => {
    const { folder: current = ".", name = "" } = PACKAGE_PLACE_PATTERN.exec(key)?.groups ?? {};
    const folder = formerFolders.get(current);
    const isChanged =
      folder !== undefined &&
      DEPENDENCY_NAME_PATTERN.test(name) &&
      !entry?.link &&
      entry?.version !== inBase.get(path.posix.join(folder, "node_modules", name))?.version;
    if (!isChanged) return [];
    const { version, bin, peerDependencies, peerDependenciesMeta } = Object(entry);
    return [{ folder, name, version, bin, peerDependencies, peerDependenciesMeta }];
  });
}

function isVerifiedTarball(entry) {
  return (
    typeof entry?.resolved === "string" &&
    entry.resolved.startsWith(REGISTRY_TARBALL_PREFIX) &&
    typeof entry.integrity === "string" &&
    INTEGRITY_PATTERN.test(entry.integrity)
  );
}

function claimsToBeBundled({ inBundle, link, resolved, integrity }) {
  const isBundled = typeof inBundle === "boolean" && inBundle;
  return isBundled && !link && resolved === undefined && integrity === undefined;
}

function isListedByLockedPackageAround(key, packages) {
  const { around, name } = BUNDLED_KEY_PATTERN.exec(key)?.groups ?? {};
  if (around === undefined || !claimsToBeBundled(Object(packages[key]))) return false;
  const { bundleDependencies } = Object(packages[around]);
  const isListed = Array.isArray(bundleDependencies) && bundleDependencies.includes(name);
  return (
    (isListed && isVerifiedTarball(packages[around])) ||
    isListedByLockedPackageAround(around, packages)
  );
}

function lockedPlaceProblem(key, packages, { workspaces, allowBundled }) {
  const entry = packages[key];
  if (key === "" || workspaces.has(key)) return "";
  if (!LOCK_KEY_PATTERN.test(withoutWorkspace(key, workspaces))) {
    return `${key} is not a node_modules path`;
  }
  if (entry?.link && workspaces.has(entry.resolved)) return "";
  if (isVerifiedTarball(entry)) return "";
  if (allowBundled && claimsToBeBundled(Object(entry))) {
    return isListedByLockedPackageAround(key, packages)
      ? ""
      : `${key} has no address and no hash, and no locked package around it lists it in bundleDependencies, so npm could download it unchecked. Let npm write package-lock.json again. If this stays, do without the package that brings it`;
  }
  return `${key} is not a public npm registry tarball with an integrity hash`;
}

export function lockfileProblem(lockText, { allowRootFields = false, allowBundled = false } = {}) {
  let lock;
  try {
    lock = JSON.parse(lockText);
  } catch {
    return "package-lock.json is not valid JSON";
  }
  if (!lock || typeof lock.packages !== "object" || lock.packages === null) {
    return "package-lock.json has no packages map (lockfileVersion 2 or later is needed)";
  }
  const workspaces = allowRootFields ? linkedWorkspaces(lock.packages) : new Set();
  for (const [key, entry] of Object.entries(lock.packages)) {
    const problem =
      dependencySpecProblem(entry, `${key || "root"} `) ||
      lockedPlaceProblem(key, lock.packages, { workspaces, allowBundled });
    if (problem) return problem;
  }
  return "";
}

function dependencySpecProblem(holder, label) {
  if (!holder || typeof holder !== "object") return "";
  for (const field of DEPENDENCY_FIELDS) {
    const deps = holder[field] ?? {};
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

export function manifestProblem(manifestText, { allowRootFields = false } = {}) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return "package.json is not valid JSON";
  }
  if (!manifest || typeof manifest !== "object") {
    return "package.json is not an object";
  }
  const refused = allowRootFields ? REFUSED_FIELDS : [...ROOT_FIELDS, ...REFUSED_FIELDS];
  for (const field of refused) {
    if (manifest[field] !== undefined) return `package.json sets ${field}`;
  }
  if (manifest.overrides !== undefined) {
    const problem = overrideProblem(manifest.overrides, "overrides");
    if (problem) return problem;
  }
  return dependencySpecProblem(manifest, "");
}
