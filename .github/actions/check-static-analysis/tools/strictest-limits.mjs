import fs from "node:fs";
import path from "node:path";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/checks";
import { invalidJsonMessage } from "#automation-core/config/json-syntax";

import { MODES_BY_STRICTNESS } from "../../resolve-run-checks-options/strictest-settings.ts";
import { BASE_FILE_UNREADABLE, isSameContent, readBaseFile, repoPrefix } from "./git-snapshots.mjs";

export function normalizeModeValue(mode) {
  return MODES_BY_STRICTNESS.find((known) => known === mode);
}

function parseRatchets(document) {
  const tools = document?.tools;
  if (!tools || typeof tools !== "object") return {};
  return Object.fromEntries(
    Object.entries(tools)
      .filter(([, entry]) => entry && typeof entry === "object")
      .map(([tool, entry]) => [
        tool,
        {
          maxFindings: Number.isFinite(entry.maxFindings) ? entry.maxFindings : undefined,
          hasMode: "mode" in entry,
        },
      ]),
  );
}

export const RATCHETS_FORMAT = { parse: parseRatchets, emptyDocument: '{"tools": {}}' };

export function rejectRatchetModes(ratchets, configPath) {
  const tools = STATIC_ANALYSIS_TOOLS.filter((tool) => ratchets[tool]?.hasMode);
  if (tools.length === 0) return;
  throw new Error(
    `${configPath}: "mode" is not read here, and it is set for ${tools.join(", ")}. This file holds only maxFindings. Fix: delete "mode" here. If a tool needs a mode of its own, set checks.staticAnalysis.tools.<tool>.mode in automation.json`,
  );
}

export function parseJson(content, source, emptyDocument) {
  const text = content.toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${source}: ${invalidJsonMessage(text, emptyDocument)}`);
  }
}

function readHeadFile(rootDir, configPath) {
  const file = path.resolve(rootDir, configPath);
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

export function readBaseAndHead(rootDir, configPath, snapshot, { parse, emptyDocument }, log) {
  const headContent = readHeadFile(rootDir, configPath);
  const head = headContent && parse(parseJson(headContent, configPath, emptyDocument));
  if (!snapshot.baseRef) return { base: head, head };
  if (!snapshot.resolvedBaseRef) {
    throw new Error(
      `the base branch ${snapshot.baseRef} is not in this clone, and a change is not judged by its own limits alone. Fetch that branch, then run again`,
    );
  }
  const readAt = (ref) =>
    readBaseFile(rootDir, ref, path.posix.join(repoPrefix(rootDir), configPath));
  if (isSameContent(headContent, readAt(snapshot.diffBaseRef))) {
    return { base: head, head };
  }
  const baseContent = readAt(snapshot.resolvedBaseRef);
  if (baseContent === null) return { base: null, head };
  const source = `${configPath} on ${snapshot.baseRef}`;
  if (baseContent === BASE_FILE_UNREADABLE) {
    throw new Error(
      `cannot read ${source} as a regular file, and a change is not judged by its own limits alone`,
    );
  }
  try {
    return { base: parse(parseJson(baseContent, source, emptyDocument)), head };
  } catch (error) {
    log(
      `[warn] ${error.message}. The limits of this change apply alone until a corrected file merges.`,
    );
    return { base: null, head };
  }
}

export function strictestLimits(base, head) {
  const mode = MODES_BY_STRICTNESS.findLast((known) => known === base.mode || known === head.mode);
  const ceilings = [base.maxFindings, head.maxFindings].filter(Number.isFinite);
  const maxFindings = ceilings.length === 0 ? undefined : Math.min(...ceilings);
  const keptFromBase = [];
  if (mode !== head.mode) keptFromBase.push(`mode is ${mode}, not ${head.mode}`);
  if (mode === "auto" && maxFindings !== head.maxFindings) {
    keptFromBase.push(
      `maxFindings is ${String(maxFindings)}, not ${String(head.maxFindings ?? "unset")}`,
    );
  }
  return { mode, maxFindings, keptFromBase };
}
