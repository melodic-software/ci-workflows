import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { installStandardsComponent } from "../../scripts/install-standards-component.ts";
import workflowCommands from "../../scripts/workflow-commands.cjs";
import workflowContracts from "../../scripts/workflow-contracts-component.cjs";

const execFileAsync = promisify(execFile);

const { escapeData, escapeProperty } = workflowCommands;
const { WORKFLOW_CONTRACTS, currentPolicyName, workflowContractsComponent } = workflowContracts;
const NAMING_POLICY = "check-workflow-naming";
const ANALYZED_POLICIES = [WORKFLOW_CONTRACTS, "concurrency-policy"];
const ALL_POLICIES = [...ANALYZED_POLICIES, NAMING_POLICY];
const POLICY_DOCS = "https://github.com/melodic-software/standards/tree/main/components";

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

function parsePolicies(raw: string | undefined): readonly string[] {
  const given = (raw ?? "").split(/\s+/u).filter((name) => name !== "");
  const names = [...new Set(given.map(currentPolicyName))];
  const unknown = names.find((name) => !ALL_POLICIES.includes(name));
  if (unknown === undefined) return names;
  throw new Error(
    `"${unknown}" is not a policy. Fix: name one of ${ALL_POLICIES.join(", ")} in the inputs of the calling step.`,
  );
}

function readFindings(report: string): readonly Finding[] | undefined {
  try {
    return (JSON.parse(report) as { findings?: readonly Finding[] }).findings;
  } catch {
    return undefined;
  }
}

const componentOf = (standardsRoot: string, policy: string): string =>
  policy === WORKFLOW_CONTRACTS ? workflowContractsComponent(standardsRoot) : policy;

async function analyze(standardsRoot: string, policy: string): Promise<PolicyResult> {
  const component = componentOf(standardsRoot, policy);
  const entry = path.join(standardsRoot, "components", component, `${component}.mjs`);
  let stdout = "";
  let stderr = "";
  let errText = "";
  try {
    ({ stdout, stderr } = await execFileAsync(process.execPath, [entry, "--root", ".", "--json"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }));
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; message?: string };
    stdout = failed.stdout ?? "";
    stderr = failed.stderr ?? "";
    errText = failed.message ?? String(error);
  }
  const findings = readFindings(stdout);
  return findings === undefined
    ? { policy, findings: [], problem: `could not run: ${stderr || errText}` }
    : { policy, findings: findings.filter(({ level }) => level !== "info") };
}

const onOneLine = (text: string): string => text.trim().replaceAll(/\s*[\r\n]+\s*/gu, " ");

function describe(result: PolicyResult): string[] {
  const { policy, findings, problem, note = "passed" } = result;
  if (problem !== undefined) return [onOneLine(`${policy}: ${problem}`)];
  if (findings.length === 0) return [`${policy}: ${note}`];
  return [
    `${policy}: ${String(findings.length)} finding(s)`,
    ...findings.map(({ file, job, rule, message }) =>
      onOneLine(`- ${file}${job === undefined ? "" : `#${job}`}: ${rule}: ${message}`),
    ),
  ];
}

function namingResult(outcome: string, enforcing: boolean): PolicyResult {
  const base = { policy: NAMING_POLICY, findings: [] };
  if (outcome !== "success") {
    return { ...base, problem: "found wrong names or could not run; its own report above says" };
  }
  return enforcing ? base : { ...base, note: "finished; its own report above lists any finding" };
}

function printAnnotations(result: PolicyResult, level: string): void {
  for (const { file, job, rule, message } of result.findings) {
    const subject = job === undefined ? "" : `job ${job}: `;
    process.stdout.write(
      `::${level} file=${escapeProperty(file)},title=${escapeProperty(`${result.policy} ${rule}`)}::${escapeData(subject + message)}\n`,
    );
  }
}

function writeSummary(heading: string, results: readonly PolicyResult[]): void {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  const lines = results.flatMap(describe).join("\n");
  fs.appendFileSync(
    summaryFile,
    `### Workflow policies (${heading})\n\`\`\`text\n${lines}\n\`\`\`\n`,
    "utf8",
  );
}

function reportFailures(results: readonly PolicyResult[], level: string): void {
  if (results.length === 0) return;
  const names = results.map(({ policy }) => policy).join(", ");
  const advice = `Fix: change each workflow named above until the rule in its message holds; ${POLICY_DOCS} explains every rule. If a policy could not run, correct the file it names, or re-run the job after a download error. Not a fix: an exception entry for a workflow that can follow the rule, or setting checks.runChecks.workflowPolicies to advisory.`;
  process.stdout.write(
    `::${level} title=Workflow policies::${escapeData(`${names} did not pass. ${advice}`)}\n`,
  );
}

async function firstInstallProblem(
  standardsRoot: string,
  policies: readonly string[],
): Promise<string | undefined> {
  const installs = await Promise.all(
    policies.map((policy) => {
      const component = componentOf(standardsRoot, policy);
      return installStandardsComponent({ standardsRoot, component, entry: `${component}.mjs` });
    }),
  );
  return installs.find(({ problem }) => problem !== undefined)?.problem;
}

async function main(): Promise<void> {
  const mode = parseMode(process.env.MODE);
  const named = parsePolicies(process.env.POLICIES);
  const alwaysEnforced = parsePolicies(process.env.ENFORCED_POLICIES);
  const selected = named.length === 0 ? ALL_POLICIES : named;
  const isEnforced = (policy: string): boolean =>
    mode === "enforcing" || alwaysEnforced.includes(policy);
  const standardsRoot = process.env.STANDARDS_ROOT ?? "";
  const analyzed = ANALYZED_POLICIES.filter((name) => selected.includes(name));
  const installProblem = await firstInstallProblem(standardsRoot, analyzed);
  const results: PolicyResult[] =
    installProblem === undefined
      ? await Promise.all(analyzed.map((policy) => analyze(standardsRoot, policy)))
      : analyzed.map(
          (policy): PolicyResult => ({
            policy,
            findings: [],
            problem: `could not run: ${installProblem}`,
          }),
        );
  if (selected.includes(NAMING_POLICY)) {
    results.push(namingResult(process.env.NAMING_OUTCOME ?? "", isEnforced(NAMING_POLICY)));
  }
  for (const result of results) {
    process.stdout.write(`${describe(result).join("\n")}\n`);
    printAnnotations(result, isEnforced(result.policy) ? "error" : "warning");
  }
  writeSummary(
    mode === "advisory" && alwaysEnforced.length > 0
      ? `advisory; enforcing: ${alwaysEnforced.join(", ")}`
      : mode,
    results,
  );
  const failed = results.filter(
    ({ findings, problem }) => findings.length > 0 || problem !== undefined,
  );
  const blocking = failed.filter(({ policy }) => isEnforced(policy));
  reportFailures(blocking, "error");
  reportFailures(
    failed.filter(({ policy }) => !isEnforced(policy)),
    "warning",
  );
  if (blocking.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error title=Workflow policies::${escapeData(message)}\n`);
    process.exitCode = 1;
  });
}
