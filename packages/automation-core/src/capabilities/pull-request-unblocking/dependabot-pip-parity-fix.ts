/**
 * Pure, zero-trust deterministic lockstep sync planner for identical-input
 * lagging `pip` `group-by: dependency-name` directories on Dependabot PRs.
 */

import type { DeterministicDependabotFixPlan } from "./dependabot-allow-scripts-fix.ts";
import {
  type PipDependencyGroup,
  parsePipDependencyGroups,
} from "./dependabot-pip-groups.ts";

export {
  type PipDependencyGroup,
  parsePipDependencyGroups,
} from "./dependabot-pip-groups.ts";

const EXACT_PIP_VERSION_RE = /^[0-9][0-9A-Za-z.+!-]*$/u;
const PIP_PIN_RE =
  /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[A-Za-z0-9._,-]+\])?==([0-9][0-9A-Za-z.+!-]*)(\s*#.*)?$/u;
const REQUIREMENT_LINE_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._,-]+\])?==[0-9][0-9A-Za-z.+!-]*(?:[ \t]*;[ \t]*[A-Za-z0-9_.'"<>=!~ ()]+?)?(?:[ \t]+\\)?$/u;
const PIN_HEAD_RE =
  /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?:\[[^\]]+\])?==([0-9][0-9A-Za-z.+!-]*)/u;
const HASH_LINE_RE = /^[ \t]+--hash=sha256:[0-9a-f]{64}(?:[ \t]+\\)?$/u;
const BLANK_OR_COMMENT_RE = /^[ \t]*(?:#.*)?$/u;

export interface PipGroupParityInput {
  readonly dependabotYaml: string;
  readonly changedFiles: readonly string[];
  readonly readHeadFile: (repoPath: string) => Promise<string | null>;
}

interface ParsedPipPin {
  readonly name: string;
  readonly extras: string;
  readonly version: string;
}

interface LockValidationState {
  currentPkg: string;
  currentHasHash: boolean;
  foundExpected: boolean;
  packageCount: number;
}

function normalizePipName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, "-");
}

function matchesGlobPattern(pattern: string, name: string): boolean {
  const escaped = pattern
    .split("*")
    .map((part) =>
      normalizePipName(part).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
    )
    .join(".*");
  return new RegExp(`^${escaped}$`, "u").test(normalizePipName(name));
}

function parsePipPins(text: string): Map<string, ParsedPipPin> | null {
  const pins = new Map<string, ParsedPipPin>();
  for (const rawLine of text.replace(/\r\n/gu, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = PIP_PIN_RE.exec(rawLine);
    if (!match) return null;
    const key = normalizePipName(match[1] ?? "");
    if (pins.has(key)) return null;
    pins.set(key, {
      name: match[1] ?? "",
      extras: match[2] ?? "",
      version: match[3] ?? "",
    });
  }
  return pins;
}

function consumeLockLine(
  line: string,
  state: LockValidationState,
  expectedKey: string,
  expectedVersion: string,
): boolean {
  if (BLANK_OR_COMMENT_RE.test(line)) return true;
  if (HASH_LINE_RE.test(line)) {
    if (!state.currentPkg) return false;
    state.currentHasHash = true;
    return true;
  }
  if (!REQUIREMENT_LINE_RE.test(line)) return false;
  if (state.currentPkg && !state.currentHasHash) return false;
  const pinMatch = PIN_HEAD_RE.exec(line);
  if (!pinMatch) return false;
  state.currentPkg = normalizePipName(pinMatch[1] ?? "");
  state.currentHasHash = false;
  state.packageCount += 1;
  if (state.currentPkg === expectedKey && pinMatch[2] === expectedVersion) {
    state.foundExpected = true;
  }
  return true;
}

function validateHashedRequirementsTxt(
  text: string,
  expectedPkg: string,
  expectedVersion: string,
): boolean {
  if (text.includes("\0") || /\r(?!\n)/u.test(text)) return false;
  const expectedKey = normalizePipName(expectedPkg);
  const state: LockValidationState = {
    currentPkg: "",
    currentHasHash: false,
    foundExpected: false,
    packageCount: 0,
  };
  for (const line of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (!consumeLockLine(line, state, expectedKey, expectedVersion)) {
      return false;
    }
  }
  return (
    state.packageCount > 0 &&
    (!state.currentPkg || state.currentHasHash) &&
    state.foundExpected
  );
}

function moveSinglePipPin(
  requirementsIn: string,
  pkgName: string,
  fromVersion: string,
  toVersion: string,
): string | null {
  if (!EXACT_PIP_VERSION_RE.test(toVersion)) return null;
  const normalizedTarget = normalizePipName(pkgName);
  const lines = requirementsIn.split("\n");
  const matchedIndices: number[] = [];
  for (const [index, rawLine] of lines.entries()) {
    const match = PIP_PIN_RE.exec(rawLine.replace(/\r$/u, ""));
    if (
      match &&
      normalizePipName(match[1] ?? "") === normalizedTarget &&
      match[3] === fromVersion
    ) {
      matchedIndices.push(index);
    }
  }
  if (matchedIndices.length !== 1) return null;
  const idx = matchedIndices[0];
  if (idx === undefined) return null;
  lines[idx] = (lines[idx] ?? "").replace(`==${fromVersion}`, `==${toVersion}`);
  return lines.join("\n");
}

function hasIdenticalNonTargetPins(
  bumpedPins: Map<string, ParsedPipPin>,
  laggingPins: Map<string, ParsedPipPin>,
  targetKey: string,
): boolean {
  if (bumpedPins.size !== laggingPins.size) return false;
  for (const [key, bumpedPin] of bumpedPins.entries()) {
    const laggingPin = laggingPins.get(key);
    if (!laggingPin) return false;
    if (bumpedPin.extras !== laggingPin.extras) return false;
    if (key !== targetKey && bumpedPin.version !== laggingPin.version) {
      return false;
    }
  }
  return true;
}

function planLaggingDirectoryUpdate(params: {
  readonly group: PipDependencyGroup;
  readonly bumpedDir: string;
  readonly bumpedPins: Map<string, ParsedPipPin>;
  readonly bumpedTxt: string;
  readonly laggingDir: string;
  readonly laggingIn: string;
}): DeterministicDependabotFixPlan | null {
  const laggingPins = parsePipPins(params.laggingIn);
  if (!laggingPins) return null;

  for (const [key, bumpedPin] of params.bumpedPins.entries()) {
    const included = params.group.patterns.some((pattern) =>
      matchesGlobPattern(pattern, key),
    );
    const excluded = params.group.excludePatterns.some((pattern) =>
      matchesGlobPattern(pattern, key),
    );
    const laggingPin = included && !excluded ? laggingPins.get(key) : undefined;
    if (!laggingPin || laggingPin.version === bumpedPin.version) continue;
    if (!hasIdenticalNonTargetPins(params.bumpedPins, laggingPins, key)) {
      continue;
    }
    if (
      !validateHashedRequirementsTxt(
        params.bumpedTxt,
        bumpedPin.name,
        bumpedPin.version,
      )
    ) {
      continue;
    }
    const nextLaggingIn = moveSinglePipPin(
      params.laggingIn,
      laggingPin.name,
      laggingPin.version,
      bumpedPin.version,
    );
    if (nextLaggingIn === null) continue;
    return {
      kind: "pip-group-parity",
      headline: `chore(deps): sync ${bumpedPin.name}==${bumpedPin.version} lockstep pin in ${params.laggingDir}`,
      summary: `Synced ${params.laggingDir} ${bumpedPin.name} (${laggingPin.version} -> ${bumpedPin.version}) from ${params.bumpedDir}`,
      updates: [
        {
          path: `${params.laggingDir}/requirements.in`,
          contents: nextLaggingIn,
        },
        {
          path: `${params.laggingDir}/requirements.txt`,
          contents: params.bumpedTxt,
        },
      ],
    };
  }
  return null;
}

async function buildParityPlanForGroup(params: {
  readonly group: PipDependencyGroup;
  readonly bumpedDir: string;
  readonly laggingDirs: readonly string[];
  readonly readHeadFile: (repoPath: string) => Promise<string | null>;
}): Promise<DeterministicDependabotFixPlan | null> {
  const bumpedIn = await params.readHeadFile(
    `${params.bumpedDir}/requirements.in`,
  );
  const bumpedTxt = await params.readHeadFile(
    `${params.bumpedDir}/requirements.txt`,
  );
  if (bumpedIn === null || bumpedTxt === null) return null;
  const bumpedPins = parsePipPins(bumpedIn);
  if (!bumpedPins) return null;

  for (const laggingDir of params.laggingDirs) {
    const [laggingIn, laggingTxt] = await Promise.all([
      params.readHeadFile(`${laggingDir}/requirements.in`),
      params.readHeadFile(`${laggingDir}/requirements.txt`),
    ]);
    if (laggingIn === null || laggingTxt === null) continue;
    const plan = planLaggingDirectoryUpdate({
      group: params.group,
      bumpedDir: params.bumpedDir,
      bumpedPins,
      bumpedTxt,
      laggingDir,
      laggingIn,
    });
    if (plan) return plan;
  }
  return null;
}

/**
 * Plan a strictly validated lockstep sync for an identical-input lagging `pip`
 * `group-by: dependency-name` directory without running `uv` or `pip`.
 */
export async function planPipGroupParityFix(
  input: PipGroupParityInput,
): Promise<DeterministicDependabotFixPlan | null> {
  const groups = parsePipDependencyGroups(input.dependabotYaml);
  const changedSet = new Set(input.changedFiles);
  const touchedDirs = new Set(
    input.changedFiles.map((file) =>
      file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "",
    ),
  );

  for (const group of groups) {
    const bumpedDirs = group.directories.filter(
      (dir) =>
        changedSet.has(`${dir}/requirements.in`) &&
        changedSet.has(`${dir}/requirements.txt`),
    );
    const laggingDirs = group.directories.filter(
      (dir) => !touchedDirs.has(dir),
    );
    if (bumpedDirs.length !== 1 || laggingDirs.length === 0) continue;

    const bumpedDir = bumpedDirs[0];
    if (!bumpedDir) continue;
    const plan = await buildParityPlanForGroup({
      group,
      bumpedDir,
      laggingDirs,
      readHeadFile: input.readHeadFile,
    });
    if (plan) return plan;
  }
  return null;
}
