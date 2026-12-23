/**
 * Parser for `pip` `group-by: dependency-name` multi-directory entries in
 * `.github/dependabot.yml`.
 */

import { trimChar } from "#shared/runtime/index.ts";

const DEPENDABOT_ENTRY_RE =
  /^(\s*)-\s+package-ecosystem:\s*["']?([A-Za-z0-9_-]+)/u;
const DEPENDABOT_KEY_RE = /^\s*([A-Za-z0-9_-]+):\s*(.*)$/u;
const DEPENDABOT_ITEM_RE = /^\s*-\s+(.+)$/u;

export interface PipDependencyGroup {
  readonly name: string;
  readonly directories: readonly string[];
  readonly patterns: readonly string[];
  readonly excludePatterns: readonly string[];
}

interface DependabotGroupDraft {
  readonly name: string;
  readonly indent: number;
  groupBy: string | null;
  readonly patterns: string[];
  readonly excludePatterns: string[];
}

interface DependabotEntryDraft {
  readonly ecosystem: string;
  readonly keysIndent: number;
  readonly directories: string[];
  readonly groups: DependabotGroupDraft[];
}

interface DependabotParseState {
  entry: DependabotEntryDraft | null;
  section: string | null;
  group: DependabotGroupDraft | null;
  field: string | null;
}

function unquoteYaml(raw: string): string {
  return raw.trim().replace(/^(["'])(.*)\1$/u, "$2");
}

function appendGroupListItem(
  state: DependabotParseState,
  rawValue: string,
): void {
  if (!state.group) return;
  const value = unquoteYaml(rawValue);
  if (state.field === "patterns") {
    state.group.patterns.push(value);
  } else if (state.field === "exclude-patterns") {
    state.group.excludePatterns.push(value);
  }
}

function applyDependabotGroupsLine(
  state: DependabotParseState,
  indent: number,
  keyMatch: RegExpExecArray | null,
  itemMatch: RegExpExecArray | null,
): void {
  if (!state.entry) return;
  if (itemMatch) {
    appendGroupListItem(state, itemMatch[1] ?? "");
    return;
  }
  if (!keyMatch) return;
  if (!state.group || indent <= state.group.indent) {
    state.group = {
      name: keyMatch[1] ?? "",
      indent,
      groupBy: null,
      patterns: [],
      excludePatterns: [],
    };
    state.field = null;
    state.entry.groups.push(state.group);
    return;
  }
  state.field = keyMatch[1] ?? null;
  if (state.field === "group-by") {
    state.group.groupBy = unquoteYaml(keyMatch[2] ?? "");
  }
}

function applyDependabotEntryLine(
  state: DependabotParseState,
  line: string,
  indent: number,
): void {
  if (!state.entry) return;
  const keyMatch = DEPENDABOT_KEY_RE.exec(line);
  const itemMatch = DEPENDABOT_ITEM_RE.exec(line);
  if (indent === state.entry.keysIndent && !itemMatch) {
    state.section = keyMatch?.[1] ?? null;
    state.group = null;
    if (state.section === "directory") {
      state.entry.directories.push(unquoteYaml(keyMatch?.[2] ?? ""));
    }
    return;
  }
  if (state.section === "directories" && itemMatch) {
    state.entry.directories.push(unquoteYaml(itemMatch[1] ?? ""));
    return;
  }
  if (state.section === "groups") {
    applyDependabotGroupsLine(state, indent, keyMatch, itemMatch);
  }
}

function extractPipGroupsFromEntries(
  entries: readonly DependabotEntryDraft[],
): PipDependencyGroup[] {
  const result: PipDependencyGroup[] = [];
  for (const entry of entries) {
    if (entry.ecosystem !== "pip") continue;
    const literalDirs = entry.directories
      .map((dir) => trimChar(dir, "/"))
      .filter((dir) => dir !== "" && !/[*?]/u.test(dir));
    if (literalDirs.length < 2) continue;
    for (const group of entry.groups) {
      if (group.groupBy === "dependency-name" && group.patterns.length > 0) {
        result.push({
          name: group.name,
          directories: literalDirs,
          patterns: [...group.patterns],
          excludePatterns: [...group.excludePatterns],
        });
      }
    }
  }
  return result;
}

/** Parse `pip` `group-by: dependency-name` multi-directory groups from `.github/dependabot.yml`. */
export function parsePipDependencyGroups(
  dependabotYaml: string,
): PipDependencyGroup[] {
  const entries: DependabotEntryDraft[] = [];
  const state: DependabotParseState = {
    entry: null,
    section: null,
    group: null,
    field: null,
  };
  for (const raw of dependabotYaml.replace(/\r\n/gu, "\n").split("\n")) {
    const line = raw.replace(/\s+#.*$/u, "");
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const entryMatch = DEPENDABOT_ENTRY_RE.exec(line);
    if (entryMatch) {
      state.entry = {
        ecosystem: entryMatch[2] ?? "",
        keysIndent: (entryMatch[1]?.length ?? 0) + 2,
        directories: [],
        groups: [],
      };
      entries.push(state.entry);
      state.section = null;
      state.group = null;
      continue;
    }
    if (!state.entry || indent < state.entry.keysIndent) {
      state.entry = null;
      continue;
    }
    applyDependabotEntryLine(state, line, indent);
  }
  return extractPipGroupsFromEntries(entries);
}
