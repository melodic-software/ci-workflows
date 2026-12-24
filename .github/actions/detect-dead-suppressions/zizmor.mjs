import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import {
  isFullZizmorConfig,
  listOverlayEntries,
  mergeZizmorConfigs,
} from "../resolve-zizmor-config/merge-config.mjs";
import { findDeadSuppressions } from "./dead-suppressions.mjs";
import { yamlCommentOffsets } from "./yaml-comments.mjs";

const run = promisify(execFile);

const IGNORE_COMMENT = /#.*zizmor:\s*ignore\[(?<rules>[^\]]+)\]/du;
const UNUSED_RULE = "no-such-rule";
const UNLOADABLE = /^failed to load file:\/\/(?<file>.+) as /mu;

function commentSuppressions(file, text) {
  const commentOffsets = yamlCommentOffsets(text);
  return text.split("\n").flatMap((content, index) => {
    const commentOffset = commentOffsets[index];
    const match = IGNORE_COMMENT.exec(content.slice(commentOffset));
    if (match === null) return [];
    let offset = commentOffset + match.indices.groups.rules[0];
    return match.groups.rules.split(",").map((written) => {
      const rule = written.trim();
      const suppression = {
        tool: "zizmor",
        path: file,
        line: index + 1,
        rule,
        offset: offset + written.indexOf(rule),
        canHide: (finding) => finding.rule === rule && finding.path === file,
      };
      offset += written.length + 1;
      return suppression;
    });
  });
}

function configSuppressions({ file, text }) {
  return listOverlayEntries(text, { overlayName: file }).map(({ rule, entry, line }) => {
    const [workflow] = entry.split(/[:#]/u);
    return {
      tool: "zizmor",
      path: file,
      line,
      rule,
      entry,
      workflow,
      canHide: (finding) => finding.rule === rule && path.basename(finding.path) === workflow,
    };
  });
}

const overlayWith = (suppressions) =>
  [
    "rules:",
    ...Object.entries(Object.groupBy(suppressions, ({ rule }) => rule)).flatMap(
      ([rule, entries]) => [
        `  ${rule}:`,
        "    ignore:",
        ...entries.map(({ entry }) => `      - ${entry}`),
      ],
    ),
    "",
  ].join("\n");

function textWithOnly(text, suppressions, working) {
  const lines = text.split("\n");
  for (const { line, offset, rule } of suppressions
    .filter((suppression) => !working.has(suppression))
    .toReversed()) {
    const content = lines[line - 1];
    lines[line - 1] = content.slice(0, offset) + UNUSED_RULE + content.slice(offset + rule.length);
  }
  return lines.join("\n");
}

function chooseConfigs({ base, caller, localOverlay }) {
  const read = (file) => ({ file, text: readFileSync(file, "utf8") });
  if (localOverlay) return { base: read(base), overlay: read(localOverlay) };
  if (!caller) return { base: read(base) };
  const own = read(caller);
  return isFullZizmorConfig(own.text) ? { base: own } : { base: read(base), overlay: own };
}

async function audit({ binary, tree, token, cache }, config, files) {
  const args = [
    "--format=json-v1",
    "--no-exit-codes",
    "--strict-collection",
    "--no-progress",
    "--color=never",
    `--cache-dir=${cache}`,
    `--config=${config}`,
    "--",
    ...files,
  ];
  const { stdout } = await run(binary, args, {
    cwd: tree,
    env: { ...process.env, GH_TOKEN: token },
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout)
    .filter(({ ignored }) => !ignored)
    .map(({ ident, locations }) => {
      const { symbolic, concrete } =
        locations.find((location) => location.symbolic.kind === "Primary") ?? locations[0];
      const file = symbolic.key.Local.verbatim_path;
      const { row, column } = concrete.location.start_point;
      return {
        rule: ident,
        path: file,
        key: JSON.stringify([ident, file, row, column]),
      };
    });
}

async function auditLoadable(zizmor, config, files) {
  const loadable = new Set(files);
  const unread = [];
  while (loadable.size > 0) {
    try {
      return { findings: await audit(zizmor, config, [...loadable]), unread };
    } catch (error) {
      const file = UNLOADABLE.exec(error.stderr)?.groups.file;
      if (!loadable.delete(file))
        throw new Error(`zizmor failed: ${error.stderr ?? error.message}`, {
          cause: error,
        });
      unread.push(file);
    }
  }
  return { findings: [], unread };
}

export async function findDeadZizmorIgnores({ binary, tree, files, work, configs, token }) {
  const { base, overlay } = chooseConfigs(configs);
  const texts = new Map(files.map((file) => [file, readFileSync(path.join(tree, file), "utf8")]));
  const comments = [...texts].flatMap(([file, text]) => commentSuppressions(file, text));
  const entries = overlay ? configSuppressions(overlay) : [];
  const suppressions = [...comments, ...entries];
  if (suppressions.length === 0) return { dead: [], unread: [], unjudgedFiles: [] };
  const commentsByFile = Map.groupBy(comments, ({ path: file }) => file);

  const cache = path.join(work, "zizmor-cache");
  mkdirSync(cache, { recursive: true });
  const config = path.join(work, "zizmor-config.yml");
  const zizmor = { binary, tree, token, cache };
  const writeWithOnly = (working) => {
    for (const [file, own] of commentsByFile)
      writeFileSync(path.join(tree, file), textWithOnly(texts.get(file), own, working));
    const merged = mergeZizmorConfigs(
      base.text,
      overlayWith(entries.filter((entry) => working.has(entry))),
      {
        baseName: base.file,
        workflowsDirectory: path.join(tree, ".github", "workflows"),
      },
    );
    writeFileSync(config, merged.config);
  };

  writeWithOnly(new Set());
  const { findings, unread } = await auditLoadable(zizmor, config, files);
  const loaded = files.filter((file) => !unread.includes(file));
  const isJudged = (suppression) =>
    !unread.some(
      (file) => file === suppression.path || path.basename(file) === suppression.workflow,
    );
  const dead = await findDeadSuppressions({
    suppressions: suppressions.filter(isJudged),
    unsuppressedFindings: findings,
    findingsWithOnly: (working) => {
      writeWithOnly(working);
      return audit(zizmor, config, loaded);
    },
  });
  return {
    dead,
    unread: files.filter((file) => unread.includes(file)),
    unjudgedFiles: suppressions
      .filter((suppression) => !isJudged(suppression))
      .map(({ path: file }) => file),
  };
}
