import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import workflowCommands from "../../scripts/workflow-commands.cjs";

const { escapeData, escapeProperty } = workflowCommands;
const NAMING_POLICY = "check-workflow-naming";
const ANALYZED_POLICIES = ["runner-policy", "concurrency-policy"] as const;
const POLICY_DOCS =
  "https://github.com/melodic-software/standards/tree/main/components";
const NPM_CI_ARGS =
  "ci --omit=dev --ignore-scripts --no-audit --no-fund --fetch-retries=8 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=60000".split(
    " ",
  );

type Mode = "advisory" | "enforcing";

interface Finding {
  readonly rule: string;
  readonly file: string;
  readonly message: string;
  readonly job?: string;
  readonly level?: string;
}

interface PolicyResult {
  readonly policy: string;
  readonly findings: readonly Finding[];
  readonly problem?: string;
  readonly note?: string;
}

function parseMode(raw: string | undefined): Mode {
  if (raw === "advisory" || raw === "enforcing") return raw;
  throw new Error(
    `mode must be advisory or enforcing, got "${raw ?? ""}". Fix: set checks.runChecks.workflowPolicies in automation.json to one of the two. Not a fix: removing the check.`,
  );
}

function installPolicy(standardsRoot: string, policy: string): string {
  const component = path.join(standardsRoot, "components", policy);
  if (standardsRoot === "" || !fs.existsSync(component)) {
    return `components/${policy} is missing from the standards checkout`;
  }
  const install = spawnSync("npm", [...NPM_CI_ARGS, "--prefix", component], {
    encoding: "utf8",
  });
  return install.status === 0
    ? ""
    : `npm ci failed in standards components/${policy}: ${install.stderr || String(install.error)}`;
}

function readFindings(report: string): readonly Finding[] | undefined {
  try {
    return (JSON.parse(report) as { findings?: readonly Finding[] }).findings;
  } catch {
    return undefined;
  }
}

function analyze(standardsRoot: string, policy: string): PolicyResult {
  const entry = path.join(standardsRoot, "components", policy, `${policy}.mjs`);
  const run = spawnSync(process.execPath, [entry, "--root", ".", "--json"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const findings = readFindings(run.stdout);
  return findings === undefined
    ? {
        policy,
        findings: [],
        problem: `could not run: ${run.stderr || String(run.error)}`,
      }
    : { policy, findings: findings.filter(({ level }) => level !== "info") };
}

function describe(result: PolicyResult): string[] {
  const { policy, findings, problem, note = "passed" } = result;
  if (problem !== undefined) return [`${policy}: ${problem}`];
  if (findings.length === 0) return [`${policy}: ${note}`];
  return [
    `${policy}: ${String(findings.length)} finding(s)`,
    ...findings.map(
      ({ file, job, rule, message }) =>
        `- ${file}${job === undefined ? "" : `#${job}`}: ${rule}: ${message}`,
    ),
  ];
}

function namingResult(outcome: string, mode: Mode): PolicyResult {
  const base = { policy: NAMING_POLICY, findings: [] };
  if (outcome !== "success") {
    return {
      ...base,
      problem: "found wrong names or could not run; its own report above says",
    };
  }
  return mode === "enforcing"
    ? base
    : { ...base, note: "finished; its own report above lists any finding" };
}

function printAnnotations(result: PolicyResult, level: string): void {
  for (const { file, job, rule, message } of result.findings) {
    const subject = job === undefined ? "" : `job ${job}: `;
    process.stdout.write(
      `::${level} file=${escapeProperty(file)},title=${escapeProperty(`${result.policy} ${rule}`)}::${escapeData(subject + message)}\n`,
    );
  }
}

function writeSummary(mode: Mode, results: readonly PolicyResult[]): void {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  const lines = results.flatMap(describe).join("\n");
  fs.appendFileSync(
    summaryFile,
    `### Workflow policies (${mode})\n\`\`\`text\n${lines}\n\`\`\`\n`,
    "utf8",
  );
}

function main(): void {
  const mode = parseMode(process.env.MODE);
  const standardsRoot = process.env.STANDARDS_ROOT ?? "";
  const installProblem = ANALYZED_POLICIES.map((policy) =>
    installPolicy(standardsRoot, policy),
  ).find((problem) => problem !== "");
  const results = [
    ...ANALYZED_POLICIES.map((policy) =>
      installProblem === undefined
        ? analyze(standardsRoot, policy)
        : {
            policy,
            findings: [],
            problem: `could not run: ${installProblem}`,
          },
    ),
    namingResult(process.env.NAMING_OUTCOME ?? "", mode),
  ];
  const level = mode === "enforcing" ? "error" : "warning";
  for (const result of results) {
    process.stdout.write(`${describe(result).join("\n")}\n`);
    printAnnotations(result, level);
  }
  writeSummary(mode, results);
  const failed = results.filter(
    ({ findings, problem }) => findings.length > 0 || problem !== undefined,
  );
  if (failed.length === 0) return;
  const names = failed.map(({ policy }) => policy).join(", ");
  const advice = `Fix: change each workflow named above until the rule in its message holds; ${POLICY_DOCS} explains every rule. If a policy could not run, correct the file it names, or re-run the job after a download error. Not a fix: an exception entry for a workflow that can follow the rule, or setting checks.runChecks.workflowPolicies to advisory.`;
  process.stdout.write(
    `::${level} title=Workflow policies::${escapeData(`${names} did not pass. ${advice}`)}\n`,
  );
  if (mode === "enforcing") process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(
      `::error title=Workflow policies::${escapeData(message)}\n`,
    );
    process.exitCode = 1;
  }
}
