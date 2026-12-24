#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ALLOWED_OVERLAY_RULES = new Set(["dangerous-triggers", "github-app"]);
const LOCAL_OVERLAY_NAME = "zizmor-local.yaml";
const WORKFLOW_LOCATION = /^[\w.-]+\.ya?ml(?::\d+){0,2}$/u;
const LINE_ENTRY = /^[\w.-]+\.ya?ml:\d+$/u;
const STEP_ENTRY =
  /^(?<workflow>[\w.-]+\.ya?ml)#(?:(?<job>[a-z_][\w-]*)\.)?(?<step>[a-z_][\w-]*)$/iu;
const NEW_ENTRY_ORDER =
  "a new entry works only once it is on the base branch. For a new or renamed step, first merge its entry together with a step that has that id and a scoped token (`repositories:` or no `owner:`, and `permission-*`), then widen the token in a second change";

export function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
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

export function listOverlayEntries(
  overlayText,
  { strictRules = true, overlayName = "zizmor overlay" } = {},
) {
  const listed = [];
  let inRules = false;
  let currentRule = null;
  let inIgnoreList = false;

  for (const [index, rawLine] of overlayText.split(/\r?\n/).entries()) {
    const line = stripComment(rawLine).trimEnd();
    const failure = (message) => new Error(`${overlayName}:${index + 1}: ${message}`);
    if (line.trim().length === 0) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      if (trimmed !== "rules:") {
        throw failure(`zizmor overlay may only declare top-level "rules:" (found: "${trimmed}").`);
      }
      inRules = true;
      currentRule = null;
      inIgnoreList = false;
      continue;
    }

    if (!inRules) {
      throw failure(`unexpected indented line before "rules:": "${trimmed}".`);
    }

    if (indent === 2 && trimmed.endsWith(":")) {
      currentRule = unquote(trimmed.slice(0, -1));
      inIgnoreList = false;
      if (strictRules && !ALLOWED_OVERLAY_RULES.has(currentRule)) {
        throw failure(
          `zizmor overlay may only extend ${[...ALLOWED_OVERLAY_RULES].join(", ")}; found disallowed rule "${currentRule}". Fix: delete that rule from the overlay; the shared rules live in .github/zizmor.yaml of melodic-software/standards. Copying the shared configuration here is not a fix.`,
        );
      }
      continue;
    }

    if (ALLOWED_OVERLAY_RULES.has(currentRule)) {
      if (indent === 4 && trimmed.includes(":")) {
        const key = unquote(trimmed.slice(0, trimmed.indexOf(":")));
        if (key !== "ignore") {
          throw failure(
            `zizmor overlay rule "${currentRule}" may only set "ignore" (found: "${key}").`,
          );
        }
        const inlineRest = trimmed.slice(trimmed.indexOf(":") + 1).trim();
        if (inlineRest.length > 0) {
          throw failure(`zizmor overlay "${currentRule}.ignore" must use a block sequence.`);
        }
        inIgnoreList = true;
        continue;
      }

      if (inIgnoreList && indent >= 4 && trimmed.startsWith("- ")) {
        const entry = unquote(trimmed.slice(2));
        if (entry.length === 0) {
          throw failure(`overlay.rules.${currentRule}.ignore entries must be non-empty.`);
        }
        if (entry.includes("*") || entry.includes("..")) {
          throw failure(
            `overlay.rules.${currentRule}.ignore entry "${entry}" must name an explicit workflow file without wildcards or parent traversal.`,
          );
        }
        if (currentRule === "github-app" && !LINE_ENTRY.test(entry) && !STEP_ENTRY.test(entry)) {
          throw failure(
            `overlay.rules.github-app.ignore entry ${JSON.stringify(entry)} must be step-pinned or line-pinned. Fix: write <workflow>.yml#<step-id>, <workflow>.yml#<job-id>.<step-id> or <workflow>.yml:<line>. Ignoring the whole workflow is not a fix.`,
          );
        }
        if (currentRule !== "github-app" && !WORKFLOW_LOCATION.test(entry)) {
          throw failure(
            `overlay.rules.${currentRule}.ignore entry ${JSON.stringify(entry)} is not a workflow file. Fix: write one "- <workflow>.yml" or "- <workflow>.yml:<line>" per line, with ordinary line breaks and nothing else in the entry. Moving the setting to another rule is not a fix.`,
          );
        }
        listed.push({ rule: currentRule, entry, line: index + 1 });
        continue;
      }

      throw failure(`unsupported syntax under overlay rule "${currentRule}": "${trimmed}".`);
    }
  }

  return listed;
}

function parseOverlayAllowedRules(overlayText, options) {
  const ignoresByRule = Map.groupBy(listOverlayEntries(overlayText, options), ({ rule }) => rule);
  return new Map(
    [...ignoresByRule].map(([rule, listed]) => [
      rule,
      [...new Set(listed.map(({ entry }) => entry))],
    ]),
  );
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

function parseHeadOverlay(headOverlayText, { strictRules, headMayBeFullConfig, headOverlayName }) {
  if (!strictRules || headOverlayText === null || headOverlayText === undefined) {
    return null;
  }
  if (headMayBeFullConfig && isFullZizmorConfig(headOverlayText)) {
    return new Map();
  }
  return parseOverlayAllowedRules(headOverlayText, {
    strictRules: true,
    overlayName: headOverlayName,
  });
}

function resolveEffectiveOverlay(overlayText, headAllowed, { strictRules, overlayName }) {
  if (overlayText === null || overlayText === undefined || overlayText.trim().length === 0) {
    return new Map();
  }

  try {
    return parseOverlayAllowedRules(overlayText, { strictRules, overlayName });
  } catch (error) {
    if (!strictRules || headAllowed === null) {
      throw error;
    }
    const baseAllowed = parseOverlayAllowedRules(overlayText, {
      strictRules: false,
      overlayName,
    });
    if (!isOverlaySubset(headAllowed, baseAllowed)) {
      throw error;
    }
    return headAllowed;
  }
}

function contentRows(workflowText) {
  return workflowText
    .replace(/^\uFEFF/u, "")
    .split(/\r?\n/u)
    .flatMap((raw, index) => {
      const content = stripComment(raw).trimEnd();
      return content.trim().length === 0
        ? []
        : [
            {
              number: index + 1,
              indent: indentOf(content),
              text: content.trim(),
            },
          ];
    });
}

function blockMapping(rows) {
  const entries = [];
  for (const row of rows) {
    const key = /^(?<name>[^:]+):(?:\s+(?<value>.*))?$/u.exec(row.text)?.groups;
    const isKey = key && row.indent === rows[0].indent && !/^-(?:\s|$)/u.test(row.text);
    if (isKey) {
      entries.push({
        key: unquote(key.name),
        value: key.value ?? "",
        number: row.number,
        body: [],
      });
    } else {
      entries.at(-1)?.body.push(row);
    }
  }
  return entries;
}

function blockSequence(rows) {
  const items = [];
  for (const row of rows) {
    const marker = row.indent === rows[0].indent ? /^-(?:\s+|$)/u.exec(row.text) : null;
    if (marker === null) {
      items.at(-1)?.push(row);
      continue;
    }
    const text = row.text.slice(marker[0].length);
    const holdsOnlyAnchor = /^(?:&\S+)?$/u.test(text);
    items.push(holdsOnlyAnchor ? [] : [{ ...row, indent: row.indent + marker[0].length, text }]);
  }
  return items;
}

function childRows(entries, key) {
  return entries.find((entry) => entry.key === key)?.body ?? [];
}

function flattenSteps(rows) {
  return blockSequence(rows).flatMap((stepRows) => {
    const step = blockMapping(stepRows);
    return [step, ...flattenSteps(childRows(step, "parallel"))];
  });
}

function workflowSteps(workflowText) {
  const workflow = blockMapping(contentRows(workflowText));
  return blockMapping(childRows(workflow, "jobs")).flatMap((job) =>
    flattenSteps(childRows(blockMapping(job.body), "steps")).map((step) => {
      const id = step.find(({ key }) => key === "id");
      const uses = step.find(({ key }) => key === "uses");
      return {
        job: job.key,
        id: id && unquote(id.value),
        usesLine: uses?.value ? uses.number : uses?.body[0]?.number,
      };
    }),
  );
}

function describeAmbiguousStep(entry, matches) {
  const { workflow, step } = STEP_ENTRY.exec(entry).groups;
  const jobs = [...new Set(matches.map(({ job }) => job))];
  const jobForms = jobs.map((job) => `${workflow}#${job}.${step}`).join(" or ");
  const alternative =
    jobs.length > 1 ? `, or, if this change adds the entry, write ${jobForms}` : "";
  return `step id "${step}" occurs ${matches.length} times in .github/workflows/${workflow} (jobs: ${jobs.join(", ")}). Fix: give each step its own id${alternative}. Switching to a line number is not a fix.`;
}

function locateStep(entry, workflowsDirectory) {
  const { workflow, job, step } = STEP_ENTRY.exec(entry).groups;
  const file = path.join(workflowsDirectory, workflow);
  const shownFile = `.github/workflows/${workflow}`;
  const remedy = `Fix: correct the entry if this change adds it; restore the workflow, job or step id if this change renamed it; delete the entry in the same change if the step is gone. Note: ${NEW_ENTRY_ORDER}. Switching to a line number is not a fix.`;
  if (!existsSync(file)) {
    return { problem: `${shownFile} does not exist. ${remedy}` };
  }
  const matches = workflowSteps(readFileSync(file, "utf8")).filter(
    (candidate) => candidate.id === step && (job === undefined || candidate.job === job),
  );
  if (matches.length === 0) {
    const place = job === undefined ? shownFile : `job "${job}" of ${shownFile}`;
    return {
      problem: `${place} has no block-style step with id "${step}". ${remedy}`,
    };
  }
  if (matches.length > 1) {
    return { problem: describeAmbiguousStep(entry, matches) };
  }
  if (matches[0].usesLine === undefined) {
    return {
      problem: `step "${step}" in ${shownFile} has no "uses:", so it cannot have a github-app finding. ${remedy}`,
    };
  }
  return { location: `${workflow}:${matches[0].usesLine}` };
}

function pinToLines(entries, headEntries, workflowsDirectory) {
  const pins = [];
  const dropped = [];
  for (const entry of entries) {
    if (!STEP_ENTRY.test(entry)) {
      pins.push({ entry });
      continue;
    }
    const { location, problem } = locateStep(entry, workflowsDirectory);
    if (location !== undefined) {
      pins.push({ entry: location, step: entry });
    } else if (headEntries !== null && !headEntries.includes(entry)) {
      dropped.push(entry);
    } else {
      throw new Error(`overlay.rules.github-app.ignore entry "${entry}": ${problem}`);
    }
  }
  return { pins, dropped };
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
    if (lineIndent === indent && colon !== -1 && unquote(content.slice(0, colon)) === key) {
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

  const firstChild = lines.findIndex((line, index) => index > ruleKey.index && hasContent(line));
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
  const {
    baseName = "base zizmor config",
    strictRules = true,
    overlayName,
    headOverlayText = null,
    headOverlayName,
    headMayBeFullConfig = true,
    workflowsDirectory = path.join(".github", "workflows"),
  } = options;
  const normalizedBase = baseText.endsWith("\n") ? baseText : `${baseText}\n`;
  const lines = normalizedBase.split("\n");
  const headAllowed = parseHeadOverlay(headOverlayText, {
    strictRules,
    headMayBeFullConfig,
    headOverlayName,
  });
  for (const entries of headAllowed?.values() ?? []) {
    pinToLines(entries, null, workflowsDirectory);
  }
  const effective = resolveEffectiveOverlay(overlayText, headAllowed, {
    strictRules,
    overlayName,
  });
  const pendingSteps = (headAllowed?.get("github-app") ?? []).filter(
    (entry) => !effective.get("github-app")?.includes(entry),
  );
  const droppedIgnores = [];
  const joins = [...effective].map(([rule, entries]) => {
    const headEntries = headAllowed && (headAllowed.get(rule) ?? []);
    const { pins, dropped } = pinToLines(entries, headEntries, workflowsDirectory);
    droppedIgnores.push(...dropped.map((entry) => ({ rule, entry })));
    return { rule, pins, base: locateBaseIgnores(lines, rule, baseName) };
  });

  const lastFirst = joins
    .toReversed()
    .toSorted(
      (a, b) =>
        b.base.insertAt - a.base.insertAt || Number(b.base.isNewRule) - Number(a.base.isNewRule),
    );
  for (const { pins, base } of lastFirst) {
    const added = [...new Set(pins.map(({ entry }) => entry))].filter(
      (entry) => !base.existing.includes(entry),
    );
    if (added.length > 0) {
      lines.splice(
        base.insertAt,
        0,
        ...base.header,
        ...added.map((entry) => `${base.itemIndent}- ${entry}`),
      );
    }
  }

  const overlayIgnores = joins.flatMap(({ rule, pins, base }) =>
    pins.map((pin) => ({
      rule,
      ...pin,
      inBase: base.existing.includes(pin.entry),
    })),
  );
  return {
    config: lines.join("\n"),
    overlayIgnores,
    droppedIgnores,
    pendingSteps,
  };
}

function workflowsDirectoryBeside(overlayPath) {
  const directory = path.dirname(path.resolve(overlayPath));
  const belowRepositoryRoot = path.join(directory, ".github", "workflows");
  const besideOverlay = path.join(directory, "workflows");
  if (path.basename(directory) !== ".github" || !existsSync(besideOverlay)) {
    return belowRepositoryRoot;
  }
  if (existsSync(belowRepositoryRoot)) {
    throw new Error(
      `${overlayPath}: both ${besideOverlay} and ${belowRepositoryRoot} exist, so a step entry could name a step in either. Fix: delete or move the one that GitHub does not run; it runs only .github/workflows at the repository root. Renaming a step or removing its entry is not a fix.`,
    );
  }
  return besideOverlay;
}

async function readIfPresent(file, absentText) {
  return existsSync(file) ? readFile(file, "utf8") : absentText;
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
  const headOverlay = values["head-overlay"];
  const checkedOutOverlay = headOverlay ?? values.overlay;
  const isBaseCopy = checkedOutOverlay !== values.overlay;
  const { config, overlayIgnores, droppedIgnores, pendingSteps } = mergeZizmorConfigs(
    baseText,
    values.overlay ? await readIfPresent(values.overlay, null) : null,
    {
      strictRules: !values["allow-full-config"],
      overlayName: isBaseCopy ? `${values.overlay} (copied from the base branch)` : values.overlay,
      headOverlayName: headOverlay,
      headOverlayText: headOverlay ? await readIfPresent(headOverlay, "") : null,
      headMayBeFullConfig: path.basename(headOverlay ?? "") !== LOCAL_OVERLAY_NAME,
      baseName: values.base,
      workflowsDirectory: checkedOutOverlay
        ? workflowsDirectoryBeside(checkedOutOverlay)
        : undefined,
    },
  );
  await writeFile(path.resolve(values.output), config, "utf8");
  for (const { rule, entry, step, inBase } of overlayIgnores) {
    const origin = inBase
      ? "already in the base config, so the overlay line is redundant"
      : "from the overlay";
    const named = step === undefined ? entry : `${step} (${entry})`;
    process.stdout.write(`zizmor ignore ${rule} ${named}: ${origin}\n`);
  }
  for (const { rule, entry } of droppedIgnores) {
    process.stdout.write(
      `zizmor ignore ${rule} ${entry}: dropped, because this change removes the entry and no single step matches it\n`,
    );
  }
  for (const entry of pendingSteps) {
    process.stdout.write(
      `zizmor ignore github-app ${entry}: not applied, because ${NEW_ENTRY_ORDER}\n`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`merge-config: ${error.message}\n`);
    process.exitCode = 1;
  });
}
