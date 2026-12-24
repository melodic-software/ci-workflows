import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import workflowCommands from "../../scripts/workflow-commands.cjs";

const { escapeData, escapeProperty } = workflowCommands;

const VALID_MODES = new Set(["advisory", "enforcing"]);
const MAX_BUFFER = 64 * 1024 * 1024;
const CHECKERS = [
  {
    check: "literal-ban-model-version",
    entry: "components/literal-ban-policy/check-literal-bans.mjs",
    policy: "components/literal-ban-policy/model-version.json",
  },
  {
    check: "vars-registry",
    entry: "components/configuration-switches/check-vars-registry.mjs",
  },
  {
    check: "no-magic-ids",
    entry: "components/no-magic-ids/check-no-magic-ids.mjs",
  },
];

function parseMode(raw) {
  const value = String(raw ?? "advisory").trim();
  if (VALID_MODES.has(value)) return value;
  throw new Error(`mode must be advisory or enforcing, got "${value}"`);
}

function parseJsonFindings(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    if (Array.isArray(parsed?.findings)) return parsed.findings;
    return undefined;
  } catch {
    return undefined;
  }
}

function runNodeScript(entry, args) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
  const findings = parseJsonFindings(result.stdout);
  if (findings === undefined) {
    return {
      findings: [],
      problem: (result.stderr || String(result.error || `exit ${result.status}`)).trim(),
    };
  }
  return { findings };
}

function runChecker({ check, entry, policy }, standardsRoot, targetRoot) {
  const missing = [entry, policy].find(
    (file) => file !== undefined && !fs.existsSync(path.join(standardsRoot, file)),
  );
  if (missing !== undefined) {
    return {
      check,
      findings: [],
      problem: `${missing} is missing from the standards checkout, so this check did not run. Fix: re-run the job if the download failed, else restore the file in melodic-software/standards. Not a fix: removing the check.`,
    };
  }
  const policyArguments =
    policy === undefined ? [] : ["--policy", path.join(standardsRoot, policy)];
  const outcome = runNodeScript(path.join(standardsRoot, entry), [
    "--root",
    targetRoot,
    ...policyArguments,
    "--json",
  ]);
  return { check, ...outcome };
}

export function runPolicyLiterals({ standardsRoot, targetRoot = ".", mode = "advisory" }) {
  const parsedMode = parseMode(mode);
  const resolvedRoot = path.resolve(targetRoot);
  const resolvedStandards = String(standardsRoot ?? "").trim();
  if (!resolvedStandards || !fs.existsSync(resolvedStandards)) {
    return {
      mode: parsedMode,
      ok: parsedMode === "advisory",
      results: [
        {
          check: "standards-checkout",
          findings: [],
          problem: "standards checkout path is missing or unavailable",
        },
      ],
    };
  }

  const results = CHECKERS.map((checker) => runChecker(checker, resolvedStandards, resolvedRoot));
  const hasIssues = results.some(
    ({ findings, problem }) => findings.length > 0 || problem !== undefined,
  );
  return {
    mode: parsedMode,
    ok: !hasIssues || parsedMode === "advisory",
    results,
  };
}

const onOneLine = (text) =>
  String(text ?? "")
    .trim()
    .replaceAll(/\s*[\r\n]+\s*/gu, " ");

function describeResult({ check, findings, problem }) {
  if (problem !== undefined) return [onOneLine(`${check}: ${problem}`)];
  if (findings.length === 0) return [`${check}: passed`];
  return [
    `${check}: ${String(findings.length)} finding(s)`,
    ...findings.map(({ file, line, rule, message }) =>
      onOneLine(
        `- ${file}${line === undefined ? "" : `:${String(line)}`}: ${rule ?? check}: ${message}`,
      ),
    ),
  ];
}

function emitAnnotations(results, level) {
  for (const { check, findings, problem } of results) {
    if (problem !== undefined) {
      process.stdout.write(
        `::${level} title=${escapeProperty(check)}::${escapeData(onOneLine(problem))}\n`,
      );
      continue;
    }
    for (const { file, line, rule, message } of findings) {
      const location = [
        ...(file ? [`file=${escapeProperty(file)}`] : []),
        ...(line ? [`line=${String(line)}`] : []),
        `title=${escapeProperty(`${check} ${rule ?? ""}`.trim())}`,
      ].join(",");
      process.stdout.write(`::${level} ${location}::${escapeData(onOneLine(message))}\n`);
    }
  }
}

export function main(env = process.env) {
  const report = runPolicyLiterals({
    standardsRoot: env.STANDARDS_ROOT ?? "",
    targetRoot: env.TARGET_ROOT || ".",
    mode: env.MODE || "advisory",
  });
  const level = report.mode === "enforcing" ? "error" : "warning";
  const lines = report.results.flatMap(describeResult);
  process.stdout.write(`${lines.join("\n")}\n`);
  emitAnnotations(report.results, level);
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Policy literals (${report.mode})\n\`\`\`text\n${lines.join("\n")}\n\`\`\`\n`,
      "utf8",
    );
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error title=Policy literals::${escapeData(message)}\n`);
    process.exitCode = 1;
  }
}
