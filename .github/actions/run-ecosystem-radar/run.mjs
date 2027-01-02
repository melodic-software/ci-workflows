import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { renderIssueBody } from "#automation-core/presentation";
import { readTextNames } from "#automation-core/text-rules";

import workflowCommands from "../../scripts/workflow-commands.cjs";

const { escapeData } = workflowCommands;

const ROLLUP_MARKER = "<!-- ecosystem-radar-rollup -->";
const RADAR_REL_PATH = path.join("components", "ecosystem-radar", "check-ecosystem-radar.mjs");
const MAX_BUFFER = 32 * 1024 * 1024;

function currentQuarterLabel(now = new Date()) {
  const quarter = Math.floor(now.getUTCMonth() / 3) + 1;
  return `${now.getUTCFullYear()}-Q${quarter}`;
}

function renderFallbackMarkdown(parsed) {
  const findings = Array.isArray(parsed?.findings) ? parsed.findings : [];
  if (findings.length === 0) return "No ecosystem or tooling health signals fired.";
  return [
    `Found ${findings.length} tooling/ecosystem signal(s):`,
    "",
    ...findings.map((item) => {
      const tool = item.tool ?? item.name ?? item.id ?? "unknown";
      const signal = item.signal ?? item.category ?? item.kind ?? "signal";
      const message = item.message ?? item.summary ?? JSON.stringify(item);
      return `- **${tool}** (${signal}): ${message}`;
    }),
  ].join("\n");
}

function appendOutput(outputPath, key, value) {
  if (!outputPath) return;
  fs.appendFileSync(outputPath, `${key}=${String(value)}\n`, "utf8");
}

function defaultRun(command, args, env) {
  return spawnSync(command, args, { encoding: "utf8", env, maxBuffer: MAX_BUFFER });
}

const failureText = ({ stderr, stdout }) => (stderr || stdout || "").trim();

const TRUSTED_ROLLUP_AUTHORS = new Set([
  "app/github-actions",
  "github-actions",
  "github-actions[bot]",
]);

function isTrustedRollupIssue(issue) {
  const author = String(issue?.author?.login ?? "")
    .trim()
    .toLowerCase();
  return TRUSTED_ROLLUP_AUTHORS.has(author) && String(issue?.body ?? "").includes(ROLLUP_MARKER);
}

function reconcileTrackingIssue({ repository, body, quarter, env, run }) {
  const runGh = (label, args) => {
    const result = run("gh", args, env);
    if (result.status !== 0) throw new Error(`gh issue ${label} failed: ${failureText(result)}`);
    return result;
  };
  const listResult = runGh("list", [
    "issue",
    "list",
    "-R",
    repository,
    "--state",
    "open",
    "--author",
    "app/github-actions",
    "--search",
    "ecosystem-radar-rollup in:body",
    "--json",
    "number,author,body",
    "--limit",
    "10",
  ]);
  const openIssues = JSON.parse(listResult.stdout || "[]");
  const existing = Array.isArray(openIssues) ? openIssues.find(isTrustedRollupIssue) : undefined;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ecosystem-radar-issue-"));
  const bodyFile = path.join(tmpDir, "body.md");
  try {
    fs.writeFileSync(bodyFile, body, "utf8");
    if (existing && typeof existing.number === "number") {
      runGh(`edit #${existing.number}`, [
        "issue",
        "edit",
        String(existing.number),
        "-R",
        repository,
        "--body-file",
        bodyFile,
      ]);
      return String(existing.number);
    }

    const createResult = runGh("create", [
      "issue",
      "create",
      "-R",
      repository,
      "--title",
      `Quarterly Ecosystem & Tooling Radar (${quarter})`,
      "--body-file",
      bodyFile,
    ]);
    const match = /\/issues\/(\d+)\b/u.exec(createResult.stdout ?? "");
    return match ? match[1] : "";
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function resolveReportMarkdown(parsed) {
  for (const field of [parsed.markdown, parsed.summaryMarkdown]) {
    if (typeof field === "string" && field.trim() !== "") {
      return field.trim().replace(/^# [^\n]*\n+/u, "");
    }
  }
  return renderFallbackMarkdown(parsed);
}

export function runEcosystemRadar({
  standardsRoot = "",
  dryRun = false,
  repository = "",
  env = process.env,
  run = defaultRun,
  now = new Date(),
}) {
  const trimmedRoot = String(standardsRoot || "").trim();
  if (!trimmedRoot) {
    return {
      skipped: true,
      hasFindings: false,
      issueNumber: "",
      markdown: "Ecosystem radar skipped: no `standards` checkout directory was provided.",
    };
  }
  const entry = path.join(trimmedRoot, RADAR_REL_PATH);
  if (!fs.existsSync(entry)) {
    throw new Error(
      `ecosystem-radar expects ${RADAR_REL_PATH} in melodic-software/standards, and standardsRoot (${JSON.stringify(trimmedRoot)}) does not hold ${entry}.`,
    );
  }

  const scan = run(process.execPath, [entry, "--json"], {
    ...env,
    GITHUB_TOKEN: env.GH_TOKEN || env.GITHUB_TOKEN || "",
  });
  if (scan.status !== 0) {
    throw new Error(`check-ecosystem-radar.mjs exited ${scan.status}: ${failureText(scan)}`);
  }
  const parsed = JSON.parse(scan.stdout || "{}");
  const hasFindings = Boolean(
    parsed.hasFindings ?? (Array.isArray(parsed.findings) && parsed.findings.length > 0),
  );
  const reportMarkdown = resolveReportMarkdown(parsed);

  let issueNumber = "";
  if (hasFindings && !dryRun && repository) {
    const quarter = currentQuarterLabel(now);
    const rendered = renderIssueBody(
      {
        summary: "Each tool with a signal in this report has a decision.",
        motivation: "Without a decision, a dependency can lose its support unnoticed.",
        text: reportMarkdown,
      },
      readTextNames(trimmedRoot).issue,
    );
    const body = `${ROLLUP_MARKER}\n\n${rendered}\n`;
    issueNumber = reconcileTrackingIssue({ repository, body, quarter, env, run });
  }

  return { skipped: false, hasFindings, issueNumber, markdown: reportMarkdown };
}

export function main(env = process.env, { run = defaultRun } = {}) {
  const result = runEcosystemRadar({
    standardsRoot: (env.STANDARDS_ROOT ?? "").trim(),
    dryRun: env.DRY_RUN === "true",
    repository: (env.TARGET_REPOSITORY ?? "").trim(),
    env,
    run,
  });
  appendOutput(env.GITHUB_OUTPUT, "has-findings", String(result.hasFindings));
  appendOutput(env.GITHUB_OUTPUT, "issue-number", result.issueNumber);
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Quarterly Ecosystem & Tooling Radar\n\n${result.markdown}\n`,
      "utf8",
    );
  }
  process.stdout.write(
    `ecosystem-radar: skipped=${String(result.skipped)} hasFindings=${String(result.hasFindings)} issue=${result.issueNumber || "none"}\n`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error title=Ecosystem radar::${escapeData(message)}\n`);
    process.exitCode = 1;
  }
}
