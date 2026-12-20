/**
 * Pure, zero-trust deterministic `allowScripts` pin sync planner for
 * Dependabot pull requests.
 */

const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

const EXACT_NPM_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;

export interface DeterministicFileUpdate {
  readonly path: string;
  readonly contents: string;
}

export interface DeterministicDependabotFixPlan {
  readonly kind: "allow-scripts-pin" | "pip-group-parity";
  readonly headline: string;
  readonly summary: string;
  readonly updates: readonly DeterministicFileUpdate[];
}

interface ParsedPackageManifest {
  readonly [key: string]: unknown;
}

interface DriftedAllowScript {
  readonly oldKey: string;
  readonly newKey: string;
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(text: string): ParsedPackageManifest | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function readExactManifestVersion(
  manifest: ParsedPackageManifest,
  pkgName: string,
): string | null {
  const specs = new Set<string>();
  for (const sectionName of DEPENDENCY_SECTIONS) {
    const section = manifest[sectionName];
    if (!isPlainObject(section) || !Object.hasOwn(section, pkgName)) continue;
    const raw = section[pkgName];
    if (typeof raw !== "string") return null;
    specs.add(raw);
  }
  if (specs.size !== 1) return null;
  const [spec] = specs;
  return spec && EXACT_NPM_VERSION_RE.test(spec) ? spec : null;
}

function readLockedPackageVersion(
  lockManifest: ParsedPackageManifest,
  pkgName: string,
): string | null {
  const packages = lockManifest.packages;
  if (!isPlainObject(packages)) return null;
  const entry = packages[`node_modules/${pkgName}`];
  if (!isPlainObject(entry) || typeof entry.version !== "string") return null;
  return EXACT_NPM_VERSION_RE.test(entry.version) ? entry.version : null;
}

function splitAllowScriptsPin(
  key: string,
): { readonly name: string; readonly version: string } | null {
  const atIndex = key.lastIndexOf("@");
  if (atIndex <= 0) return null;
  const name = key.slice(0, atIndex);
  const version = key.slice(atIndex + 1);
  if (!EXACT_NPM_VERSION_RE.test(version)) return null;
  return { name, version };
}

function verifySingleAllowScriptsSwap(
  beforeObj: ParsedPackageManifest,
  afterObj: ParsedPackageManifest,
  oldKey: string,
  newKey: string,
): boolean {
  const allKeys = new Set([
    ...Object.keys(beforeObj),
    ...Object.keys(afterObj),
  ]);
  for (const key of allKeys) {
    if (key === "allowScripts") continue;
    if (canonicalJson(beforeObj[key]) !== canonicalJson(afterObj[key])) {
      return false;
    }
  }
  const beforeScripts = beforeObj.allowScripts;
  const afterScripts = afterObj.allowScripts;
  if (!isPlainObject(beforeScripts) || !isPlainObject(afterScripts)) {
    return false;
  }
  const gone = Object.keys(beforeScripts).filter(
    (key) => !Object.hasOwn(afterScripts, key),
  );
  const added = Object.keys(afterScripts).filter(
    (key) => !Object.hasOwn(beforeScripts, key),
  );
  if (gone.length !== 1 || added.length !== 1) return false;
  if (gone[0] !== oldKey || added[0] !== newKey) return false;
  if (
    canonicalJson(beforeScripts[oldKey]) !== canonicalJson(afterScripts[newKey])
  ) {
    return false;
  }
  return Object.keys(beforeScripts)
    .filter((key) => key !== oldKey)
    .every(
      (key) =>
        canonicalJson(beforeScripts[key]) === canonicalJson(afterScripts[key]),
    );
}

function collectDriftedAllowScripts(
  manifest: ParsedPackageManifest,
  lockManifest: ParsedPackageManifest,
): DriftedAllowScript[] {
  if (!isPlainObject(manifest.allowScripts)) return [];
  const drifted: DriftedAllowScript[] = [];
  for (const key of Object.keys(manifest.allowScripts)) {
    const parsed = splitAllowScriptsPin(key);
    if (!parsed) continue;
    const manifestVer = readExactManifestVersion(manifest, parsed.name);
    const lockedVer = readLockedPackageVersion(lockManifest, parsed.name);
    if (!manifestVer || !lockedVer || manifestVer !== lockedVer) continue;
    if (parsed.version === lockedVer) continue;
    drifted.push({
      oldKey: key,
      newKey: `${parsed.name}@${lockedVer}`,
      name: parsed.name,
      from: parsed.version,
      to: lockedVer,
    });
  }
  return drifted;
}

/**
 * Plan a strictly validated single-key `allowScripts` pin sync for `package.json`.
 * Returns `null` unless exactly one pinned package moved in lockstep between
 * `package.json` and `package-lock.json` and zero other keys change.
 */
export function planAllowScriptsPinFix(
  packageJsonText: string,
  packageLockText: string,
): DeterministicDependabotFixPlan | null {
  const manifest = parseJsonObject(packageJsonText);
  const lockManifest = parseJsonObject(packageLockText);
  if (!manifest || !lockManifest) return null;

  const drifted = collectDriftedAllowScripts(manifest, lockManifest);
  const target = drifted.length === 1 ? drifted[0] : undefined;
  if (!target) return null;

  const oldLiteral = JSON.stringify(target.oldKey);
  const firstIdx = packageJsonText.indexOf(oldLiteral);
  if (firstIdx < 0 || packageJsonText.indexOf(oldLiteral, firstIdx + 1) >= 0) {
    return null;
  }
  const nextText = `${packageJsonText.slice(0, firstIdx)}${JSON.stringify(target.newKey)}${packageJsonText.slice(firstIdx + oldLiteral.length)}`;
  const afterObj = parseJsonObject(nextText);
  if (
    !afterObj ||
    !verifySingleAllowScriptsSwap(
      manifest,
      afterObj,
      target.oldKey,
      target.newKey,
    )
  ) {
    return null;
  }

  return {
    kind: "allow-scripts-pin",
    headline: `chore(deps): sync allowScripts pin for ${target.name}@${target.to}`,
    summary: `Synced package.json allowScripts pin for ${target.name} (${target.from} -> ${target.to})`,
    updates: [{ path: "package.json", contents: nextText }],
  };
}
