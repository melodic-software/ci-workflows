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
