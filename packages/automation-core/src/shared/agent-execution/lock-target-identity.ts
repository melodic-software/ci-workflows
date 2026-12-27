import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

export interface LockedPathIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly realPath?: string | undefined;
}

export interface TamperedIdentityFinding {
  readonly path: string;
  readonly reason: string;
}

function collectPathAndAncestors(target: string): readonly string[] {
  const chain: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain;
}

export function snapshotLockTargetIdentities(
  targets: readonly string[],
): readonly LockedPathIdentity[] {
  const seen = new Set<string>();
  const identities: LockedPathIdentity[] = [];
  const record = (entry: string, explicitRealPath?: string): void => {
    if (seen.has(entry)) return;
    seen.add(entry);
    const stat = fs.lstatSync(entry, { bigint: true });
    const realPath =
      explicitRealPath ?? (stat.isSymbolicLink() ? fs.realpathSync(entry) : undefined);
    identities.push(
      Object.freeze({
        path: entry,
        dev: stat.dev,
        ino: stat.ino,
        ...(realPath === undefined ? {} : { realPath }),
      }),
    );
  };
  for (const target of targets) {
    const resolved = path.resolve(target);
    const real = fs.realpathSync(resolved);
    record(resolved, real);
    for (const candidate of collectPathAndAncestors(resolved)) {
      record(candidate);
    }
    if (real !== resolved) {
      for (const candidate of collectPathAndAncestors(real)) {
        record(candidate);
      }
    }
  }
  return Object.freeze(identities);
}

function checkRealpathUnchanged(
  entryPath: string,
  expectedRealPath: string,
): TamperedIdentityFinding | undefined {
  try {
    const currentReal = fs.realpathSync(entryPath);
    if (currentReal !== expectedRealPath) {
      return {
        path: entryPath,
        reason: `realpath changed (${expectedRealPath} -> ${currentReal})`,
      };
    }
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
    return { path: entryPath, reason: `realpath inaccessible (${code})` };
  }
}

function checkIdentityUnchanged(expected: LockedPathIdentity): TamperedIdentityFinding | undefined {
  let current: fs.BigIntStats;
  try {
    current = fs.lstatSync(expected.path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
    return { path: expected.path, reason: `inaccessible (${code})` };
  }
  if (current.dev !== expected.dev || current.ino !== expected.ino) {
    return {
      path: expected.path,
      reason: `dev/ino changed (${expected.dev}:${expected.ino} -> ${current.dev}:${current.ino})`,
    };
  }
  return expected.realPath === undefined
    ? undefined
    : checkRealpathUnchanged(expected.path, expected.realPath);
}

export function findTamperedIdentities(
  identities: readonly LockedPathIdentity[],
): readonly TamperedIdentityFinding[] {
  const tampered: TamperedIdentityFinding[] = [];
  for (const expected of identities) {
    const finding = checkIdentityUnchanged(expected);
    if (finding !== undefined) {
      tampered.push(finding);
    }
  }
  return tampered;
}

export function verifyLockTargetIdentities(identities: readonly LockedPathIdentity[]): void {
  const tampered = findTamperedIdentities(identities);
  if (tampered.length > 0) {
    const summary = tampered.map((item) => `${item.path}: ${item.reason}`).join("; ");
    throw new SecurityGuardError(
      "LOCK_TARGET_TAMPERED",
      `locked target or ancestor directory was renamed/replaced during execution: ${summary}`,
    );
  }
}

function matchesTamperedPath(candidate: string, tamperedPaths: readonly string[]): boolean {
  return tamperedPaths.some((tampered) => {
    if (candidate === tampered) return true;
    const prefix = tampered === path.sep ? path.sep : `${tampered}${path.sep}`;
    return candidate.startsWith(prefix);
  });
}

function resolveNearestRealpath(entry: string): string | undefined {
  let current = path.resolve(entry);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function isPathUnderTampered(entry: string, tamperedPaths: readonly string[]): boolean {
  if (tamperedPaths.length === 0) return false;
  const resolved = path.resolve(entry);
  if (matchesTamperedPath(resolved, tamperedPaths)) return true;
  const real = resolveNearestRealpath(resolved);
  return real !== undefined && matchesTamperedPath(real, tamperedPaths);
}

function makeRealTreeWritableNoFollow(root: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(root);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) {
    fs.chmodSync(root, stat.mode | 0o700);
  }
  for (const name of fs.readdirSync(root)) {
    makeRealTreeWritableNoFollow(path.join(root, name));
  }
}

function ensureDirWritable(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (!stat.isSymbolicLink() && stat.isDirectory() && (stat.mode & 0o700) !== 0o700) {
    fs.chmodSync(dir, stat.mode | 0o700);
  }
}

function unlinkOrRemoveNoFollow(resolved: string, tamperedPaths: readonly string[]): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
  const parent = path.dirname(resolved);
  if (isPathUnderTampered(parent, tamperedPaths)) {
    ensureDirWritable(parent);
  }
  if (stat.isDirectory()) {
    makeRealTreeWritableNoFollow(resolved);
    fs.rmSync(resolved, { recursive: true, force: true });
    return true;
  }
  fs.unlinkSync(resolved);
  return true;
}

function writeSnapshotNoFollow(resolved: string, content: Buffer): void {
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  const fd = fs.openSync(resolved, flags, 0o600);
  try {
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
}

function unlinkTamperedSymlink(ancestor: string, tamperedPaths: readonly string[]): void {
  const parent = path.dirname(ancestor);
  if (isPathUnderTampered(parent, tamperedPaths)) {
    ensureDirWritable(parent);
  }
  fs.unlinkSync(ancestor);
}

function inspectTamperedAncestor(
  ancestor: string,
  tamperedPaths: readonly string[],
): "continue" | "unlinked-symlink" | "missing" {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(ancestor);
  } catch {
    return "missing";
  }
  if (stat.isSymbolicLink()) {
    if (!isPathUnderTampered(ancestor, tamperedPaths)) return "continue";
    unlinkTamperedSymlink(ancestor, tamperedPaths);
    return "unlinked-symlink";
  }
  if (!stat.isDirectory()) return "missing";
  if (isPathUnderTampered(ancestor, tamperedPaths) && (stat.mode & 0o700) !== 0o700) {
    fs.chmodSync(ancestor, stat.mode | 0o700);
  }
  return "continue";
}

function neutralizeTamperedAncestor(
  ancestorsTopDown: readonly string[],
  tamperedPaths: readonly string[],
): "unlinked-symlink" | "missing" | "safe-dirs" {
  for (const ancestor of ancestorsTopDown) {
    const step = inspectTamperedAncestor(ancestor, tamperedPaths);
    if (step !== "continue") return step;
  }
  return "safe-dirs";
}

function removeTopmostTamperedAncestor(resolved: string, tamperedPaths: readonly string[]): void {
  const topDown = collectPathAndAncestors(resolved).slice().reverse();
  const topmost = topDown.find((entry) => isPathUnderTampered(entry, tamperedPaths));
  if (topmost === undefined || topmost === path.sep) return;
  unlinkOrRemoveNoFollow(topmost, tamperedPaths);
}

function isFileCommandNeutralized(resolved: string, content: Buffer): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
  if (!stat.isFile() || content.length === 0) return false;
  return fs.readFileSync(resolved).equals(content);
}

function isEntryAbsent(resolved: string): boolean {
  try {
    fs.lstatSync(resolved);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

function neutralizeSingleFileCommand(
  resolved: string,
  content: Buffer,
  tamperedPaths: readonly string[],
): boolean {
  try {
    const ancestorsTopDown = collectPathAndAncestors(path.dirname(resolved)).slice().reverse();
    if (neutralizeTamperedAncestor(ancestorsTopDown, tamperedPaths) === "safe-dirs") {
      if (unlinkOrRemoveNoFollow(resolved, tamperedPaths) && content.length > 0) {
        writeSnapshotNoFollow(resolved, content);
      }
    }
  } catch {}
  if (isFileCommandNeutralized(resolved, content)) return true;
  try {
    removeTopmostTamperedAncestor(resolved, tamperedPaths);
  } catch {}
  return isFileCommandNeutralized(resolved, content);
}

function neutralizeSingleDirectory(resolved: string, tamperedPaths: readonly string[]): boolean {
  try {
    const ancestorsTopDown = collectPathAndAncestors(path.dirname(resolved)).slice().reverse();
    if (neutralizeTamperedAncestor(ancestorsTopDown, tamperedPaths) === "safe-dirs") {
      unlinkOrRemoveNoFollow(resolved, tamperedPaths);
    }
  } catch {}
  if (isEntryAbsent(resolved)) return true;
  try {
    removeTopmostTamperedAncestor(resolved, tamperedPaths);
  } catch {}
  return isEntryAbsent(resolved);
}

export function neutralizeTamperedArtifacts(params: {
  readonly snapshots: readonly { readonly file: string; readonly content: Buffer }[];
  readonly actionsDir?: string | undefined;
  readonly tamperedPaths: readonly string[];
}): readonly string[] {
  const unneutralized: string[] = [];
  for (const { file, content } of params.snapshots) {
    if (!isPathUnderTampered(file, params.tamperedPaths)) continue;
    if (!neutralizeSingleFileCommand(path.resolve(file), content, params.tamperedPaths)) {
      unneutralized.push(file);
    }
  }
  if (
    params.actionsDir !== undefined &&
    isPathUnderTampered(params.actionsDir, params.tamperedPaths)
  ) {
    if (!neutralizeSingleDirectory(path.resolve(params.actionsDir), params.tamperedPaths)) {
      unneutralized.push(params.actionsDir);
    }
  }
  return unneutralized;
}
