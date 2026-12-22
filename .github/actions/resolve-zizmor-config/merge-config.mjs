#!/usr/bin/env node

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ALLOWED_OVERLAY_RULES = new Set(["dangerous-triggers", "github-app"]);
const FORBIDDEN_OVERLAY_KEYS = new Set(["disable", "config"]);
const WORKFLOW_LOCATION = /^[\w.-]+\.ya?ml(?::\d+){0,2}$/u;

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (
      ch === "#" &&
      !inSingle &&
      !inDouble &&
      (i === 0 || /\s/.test(line[i - 1]))
    ) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isFullZizmorConfig(configText) {
  return /^ {2}(?:unpinned-uses|dependabot-cooldown):/m.test(configText);
}

function parseOverlayAllowedRules(overlayText, { strictRules = true } = {}) {
  const ignoresByRule = new Map();
  let inRules = false;
  let currentRule = null;
  let inIgnoreList = false;

  for (const rawLine of overlayText.split(/\r?\n/)) {
    const line = stripComment(rawLine).trimEnd();
    if (line.trim().length === 0) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      if (trimmed !== "rules:") {
        throw new Error(
          `zizmor overlay may only declare top-level "rules:" (found: "${trimmed}").`,
        );
      }
      inRules = true;
      currentRule = null;
      inIgnoreList = false;
      continue;
    }

    if (!inRules) {
      throw new Error(
        `unexpected indented line before "rules:": "${trimmed}".`,
      );
    }

    if (indent === 2 && trimmed.endsWith(":")) {
      currentRule = unquote(trimmed.slice(0, -1));
      inIgnoreList = false;
      if (strictRules && !ALLOWED_OVERLAY_RULES.has(currentRule)) {
        throw new Error(
          `zizmor overlay may only extend ${[...ALLOWED_OVERLAY_RULES].join(", ")}; found disallowed rule "${currentRule}".`,
        );
      }
      continue;
    }

    if (ALLOWED_OVERLAY_RULES.has(currentRule)) {
      if (indent === 4 && trimmed.includes(":")) {
        const key = unquote(trimmed.slice(0, trimmed.indexOf(":")));
        if (FORBIDDEN_OVERLAY_KEYS.has(key) || key !== "ignore") {
          throw new Error(
            `zizmor overlay rule "${currentRule}" may only set "ignore" (found: "${key}").`,
          );
        }
        const inlineRest = trimmed.slice(trimmed.indexOf(":") + 1).trim();
        if (inlineRest.length > 0) {
          throw new Error(
            `zizmor overlay "${currentRule}.ignore" must use a block sequence.`,
          );
        }
        inIgnoreList = true;
        continue;
      }

      if (inIgnoreList && indent >= 4 && trimmed.startsWith("- ")) {
        const entry = unquote(trimmed.slice(2));
        if (entry.length === 0) {
          throw new Error(
            `overlay.rules.${currentRule}.ignore entries must be non-empty.`,
          );
        }
        if (entry.includes("*") || entry.includes("..")) {
          throw new Error(
            `overlay.rules.${currentRule}.ignore entry "${entry}" must name an explicit workflow file without wildcards or parent traversal.`,
          );
        }
        if (
          currentRule === "github-app" &&
          !/^[^:\s]+\.ya?ml:\d+$/u.test(entry)
        ) {
          throw new Error(
            `overlay.rules.github-app.ignore entry "${entry}" must be line-pinned (<workflow>.yml:<line>).`,
          );
        }
        if (!WORKFLOW_LOCATION.test(entry)) {
          throw new Error(
            `overlay.rules.${currentRule}.ignore entry ${JSON.stringify(entry)} is not a workflow file. Fix: write one "- <workflow>.yml" or "- <workflow>.yml:<line>" per line, with ordinary line breaks and nothing else in the entry. Moving the setting to another rule is not a fix.`,
          );
        }
        const list = ignoresByRule.get(currentRule) ?? [];
        list.push(entry);
        ignoresByRule.set(currentRule, list);
        continue;
      }

      throw new Error(
        `unsupported syntax under overlay rule "${currentRule}": "${trimmed}".`,
      );
    }
  }

  for (const [rule, entries] of ignoresByRule.entries()) {
    ignoresByRule.set(rule, [...new Set(entries)]);
  }
  return ignoresByRule;
}

function isOverlaySubset(candidateMap, allowedBaseMap) {
  for (const [rule, entries] of candidateMap.entries()) {
    const baseEntries = new Set(allowedBaseMap.get(rule) ?? []);
    for (const entry of entries) {
      if (!baseEntries.has(entry)) {
        return false;
      }
    }
  }
  return true;
}

function resolveEffectiveOverlay(overlayText, options) {
  const { strictRules = true, headOverlayText = null } = options;
  let headAllowed = null;
  if (
    strictRules &&
    headOverlayText !== null &&
    headOverlayText !== undefined &&
    headOverlayText.trim().length > 0 &&
    !isFullZizmorConfig(headOverlayText)
  ) {
    headAllowed = parseOverlayAllowedRules(headOverlayText, {
      strictRules: true,
    });
  }

  if (
    overlayText === null ||
    overlayText === undefined ||
    overlayText.trim().length === 0
  ) {
    return new Map();
  }

  try {
    return parseOverlayAllowedRules(overlayText, { strictRules });
  } catch (error) {
    if (!strictRules || headAllowed === null) {
      throw error;
    }
    const baseAllowed = parseOverlayAllowedRules(overlayText, {
      strictRules: false,
    });
    if (!isOverlaySubset(headAllowed, baseAllowed)) {
      throw error;
    }
    return headAllowed;
  }
}

function findKey(lines, key, indent, from) {
  for (let index = from; index < lines.length; index += 1) {
    const content = stripComment(lines[index]).trimEnd();
    if (content.length === 0) {
      continue;
    }
    const lineIndent = content.length - content.trimStart().length;
    if (lineIndent < indent) {
      return null;
    }
    const colon = content.indexOf(":");
    if (
      lineIndent === indent &&
      colon !== -1 &&
      unquote(content.slice(0, colon)) === key
    ) {
      return { index, inlineValue: content.slice(colon + 1).trim() };
    }
  }
  return null;
}

function readBlockSequence(lines, from, minIndent) {
  const items = [];
  for (let index = from; index < lines.length; index += 1) {
    const content = stripComment(lines[index]).trimEnd();
    if (content.length === 0) {
      continue;
    }
    const item = /^( *)- +(.+)$/u.exec(content);
    if (item === null || item[1].length < minIndent) {
      break;
    }
    items.push({ index, indent: item[1], entry: unquote(item[2]) });
  }
  return items;
}

function baseLayoutError(baseName, index, rule) {
  return new Error(
    `${baseName}:${index + 1}: base rule "${rule}" must use block style so overlay ignores can be joined to it. Fix: in the base config, indent "${rule}:" by 2 spaces under "rules:" and "ignore:" by 4, each on its own line, then one "- <workflow>.yml" per line. Dropping the base ignores or disabling the rule is not a fix.`,
  );
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function hasContent(line) {
  return stripComment(line).trim().length > 0;
}

function locateBaseIgnores(lines, rule, baseName) {
  const itemIndent = " ".repeat(6);
  const rulesKey = findKey(lines, "rules", 0, 0);
  if (rulesKey === null || rulesKey.inlineValue) {
    throw baseLayoutError(baseName, rulesKey?.index ?? 0, rule);
  }
  const ruleKey = findKey(lines, rule, 2, rulesKey.index + 1);
  if (ruleKey === null) {
    const misplaced = lines.findIndex((line) =>
      new RegExp(`^\\s*["']?${rule}["']?\\s*:`, "u").test(line),
    );
    if (misplaced !== -1) {
      throw baseLayoutError(baseName, misplaced, rule);
    }
    return {
      existing: [],
      isNewRule: true,
      insertAt: lines.length - 1,
      header: [`  ${rule}:`, "    ignore:"],
      itemIndent,
    };
  }

  const firstChild = lines.findIndex(
    (line, index) => index > ruleKey.index && hasContent(line),
  );
  const childIndent = firstChild === -1 ? 0 : indentOf(lines[firstChild]);
  if (ruleKey.inlineValue || (childIndent > 2 && childIndent !== 4)) {
    throw baseLayoutError(baseName, ruleKey.index, rule);
  }
  const ignoreKey = findKey(lines, "ignore", 4, ruleKey.index + 1);
  if (ignoreKey?.inlineValue) {
    throw baseLayoutError(baseName, ignoreKey.index, rule);
  }
  if (ignoreKey === null) {
    return {
      existing: [],
      isNewRule: false,
      insertAt: ruleKey.index + 1,
      header: ["    ignore:"],
      itemIndent,
    };
  }

  const items = readBlockSequence(lines, ignoreKey.index + 1, 4);
  return {
    existing: items.map(({ entry }) => entry),
    isNewRule: false,
    insertAt: (items.at(-1)?.index ?? ignoreKey.index) + 1,
    header: [],
    itemIndent: items[0]?.indent ?? itemIndent,
  };
}

export function mergeZizmorConfigs(baseText, overlayText, options = {}) {
  const { baseName = "base zizmor config" } = options;
  const normalizedBase = baseText.endsWith("\n") ? baseText : `${baseText}\n`;
  const lines = normalizedBase.split("\n");
  const joins = [...resolveEffectiveOverlay(overlayText, options)].map(
    ([rule, entries]) => ({
      rule,
      entries,
      base: locateBaseIgnores(lines, rule, baseName),
    }),
  );

  const lastFirst = joins
    .toReversed()
    .toSorted(
      (a, b) =>
        b.base.insertAt - a.base.insertAt ||
        Number(b.base.isNewRule) - Number(a.base.isNewRule),
    );
  for (const { entries, base } of lastFirst) {
    const added = entries.filter((entry) => !base.existing.includes(entry));
    if (added.length > 0) {
      lines.splice(
        base.insertAt,
        0,
        ...base.header,
        ...added.map((entry) => `${base.itemIndent}- ${entry}`),
      );
    }
  }

  const overlayIgnores = joins.flatMap(({ rule, entries, base }) =>
    entries.map((entry) => ({
      rule,
      entry,
      inBase: base.existing.includes(entry),
    })),
  );
  return { config: lines.join("\n"), overlayIgnores };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: "string" },
      overlay: { type: "string" },
      "head-overlay": { type: "string" },
      output: { type: "string" },
      "allow-full-config": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (!values.base || !values.output) {
    throw new Error(
      "usage: merge-config.mjs --base <path> [--overlay <path>] [--head-overlay <path>] [--allow-full-config] --output <path>",
    );
  }

  const baseText = await readFile(path.resolve(values.base), "utf8");
  const overlayText =
    values.overlay && existsSync(path.resolve(values.overlay))
      ? await readFile(path.resolve(values.overlay), "utf8")
      : null;
  const headOverlayText =
    values["head-overlay"] && existsSync(path.resolve(values["head-overlay"]))
      ? await readFile(path.resolve(values["head-overlay"]), "utf8")
      : null;

  const { config, overlayIgnores } = mergeZizmorConfigs(baseText, overlayText, {
    strictRules: !values["allow-full-config"],
    headOverlayText,
    baseName: values.base,
  });
  await writeFile(path.resolve(values.output), config, "utf8");
  for (const { rule, entry, inBase } of overlayIgnores) {
    const origin = inBase
      ? "already in the base config, so the overlay line is redundant"
      : "from the overlay";
    process.stdout.write(`zizmor ignore ${rule} ${entry}: ${origin}\n`);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`merge-config: ${error.message}\n`);
    process.exitCode = 1;
  });
}
