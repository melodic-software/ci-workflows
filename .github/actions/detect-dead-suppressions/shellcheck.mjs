import { execFile } from "node:child_process";
import { lstatSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { findDeadSuppressions } from "./dead-suppressions.mjs";

const run = promisify(execFile);

const UNKNOWN_DIRECTIVE = 1107;
const PARSE_FAILURE = 1072;
const UNKNOWN_KEY = "renamed=";
const UNUSED_CODE = "SC9999";
const DIRECTIVE_LINE = /#\s*shellcheck\s/u;
const DISABLE_VALUE = /^disable=(?<codes>[A-Za-z0-9,-]+)/u;
const CODE_RANGE = /^(?:SC)?(?<first>\d+)(?:-(?:SC)?(?<last>\d+))?$/u;

async function findingsIn({ binary, rcfile, tree }, file) {
  const args = [`--rcfile=${rcfile}`, "--format=json1", "--", file];
  const options = { cwd: tree, maxBuffer: 64 * 1024 * 1024 };
  let stdout;
  try {
    ({ stdout } = await run(binary, args, options));
  } catch (error) {
    if (error.code !== 1) throw new Error(`ShellCheck failed on ${file}: ${error.stderr}`);
    ({ stdout } = error);
  }
  return JSON.parse(stdout).comments.map((comment) => ({
    code: comment.code,
    line: comment.line,
    column: comment.column,
    key: JSON.stringify([
      comment.file,
      comment.line,
      comment.column,
      comment.code,
      comment.message,
    ]),
  }));
}

function replaceContent(file, text) {
  const next = `${file}.next`;
  writeFileSync(next, text, { mode: statSync(file).mode });
  renameSync(next, file);
}

function canHide(code) {
  if (code === "all") return () => true;
  const { first, last = first } = CODE_RANGE.exec(code)?.groups ?? {};
  return (finding) => finding.code >= Number(first) && finding.code <= Number(last);
}

function suppressionsAt(file, text, { line, column }) {
  const start = [...text].slice(0, column - 1).join("").length;
  const { codes } = DISABLE_VALUE.exec(text.slice(start)).groups;
  let offset = start + "disable=".length;
  return codes.split(",").map((code) => {
    const suppression = {
      tool: "ShellCheck",
      path: file,
      line,
      rule: code,
      offset,
      canHide: canHide(code),
    };
    offset += code.length + 1;
    return suppression;
  });
}

function withOnly(lines, suppressions, working) {
  const edited = [...lines];
  for (const { line, offset, rule } of suppressions
    .filter((suppression) => !working.has(suppression))
    .toReversed()) {
    const text = edited[line - 1];
    edited[line - 1] = text.slice(0, offset) + UNUSED_CODE + text.slice(offset + rule.length);
  }
  return edited.join("\n");
}

async function judgeFile(shellcheck, { file, excludedCodes }) {
  const target = path.join(shellcheck.tree, file);
  const original = readFileSync(target, "utf8");
  const lines = original.split("\n");
  const renamed = lines.map((line) =>
    DIRECTIVE_LINE.test(line) ? line.replaceAll("disable=", UNKNOWN_KEY) : line,
  );
  if (renamed.every((line, index) => line === lines[index])) return { dead: [] };
  try {
    replaceContent(target, renamed.join("\n"));
    const findings = await findingsIn(shellcheck, file);
    if (findings.some(({ code }) => code === PARSE_FAILURE)) return { dead: [], unread: file };
    const isRenamed = ({ code, line, column }) =>
      code === UNKNOWN_DIRECTIVE &&
      [...renamed[line - 1]]
        .slice(column - 1)
        .join("")
        .startsWith(UNKNOWN_KEY);
    const suppressions = findings
      .filter(isRenamed)
      .toSorted((a, b) => a.line - b.line || a.column - b.column)
      .flatMap((at) => suppressionsAt(file, lines[at.line - 1], at));
    const dead = await findDeadSuppressions({
      suppressions,
      unsuppressedFindings: findings.filter((at) => !isRenamed(at) && !excludedCodes.has(at.code)),
      findingsWithOnly: (working) => {
        replaceContent(target, withOnly(lines, suppressions, working));
        return findingsIn(shellcheck, file);
      },
    });
    return { dead };
  } finally {
    replaceContent(target, original);
  }
}

export async function findDeadShellcheckDirectives({
  binary = "shellcheck",
  rcfile,
  tree,
  files,
  extraFiles = [],
  extraExcludedCodes = "",
  jobs = Number(process.env.JOBS) || availableParallelism(),
}) {
  const codes = extraExcludedCodes.match(/\d+/gu) ?? [];
  const excludedInExtraFiles = new Set(codes.map(Number));
  const standardFiles = new Set(files);
  const waiting = [...standardFiles.union(new Set(extraFiles))]
    .filter((file) => lstatSync(path.join(tree, file)).isFile())
    .map((file) => ({
      file,
      excludedCodes: standardFiles.has(file) ? new Set() : excludedInExtraFiles,
    }));
  const results = [];
  const worker = async () => {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift())
      results.push(await judgeFile({ binary, rcfile, tree }, next));
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  return {
    dead: results.flatMap(({ dead }) => dead),
    unread: results.flatMap(({ unread }) => unread ?? []).toSorted(),
  };
}
