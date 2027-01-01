import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type IssueTextRules, readTextRules } from "#automation-core/text-rules";

import { type Source, sources } from "./alerts.ts";
import { BudgetStop, GitHub, RequestError } from "./github.ts";
import { Incomplete, identifier, repositoryName } from "./safety.ts";
import { apply, type Change, collect, type Report } from "./triage.ts";

const defaults = { floor: 400, requests: 300, pages: 10 };
const planFile = "security-triage.json";
const positive = (value: string | undefined, fallback: number) =>
  value ? identifier(Number(value)) : fallback;

function scope(env: NodeJS.ProcessEnv, issueRules: IssueTextRules) {
  const owner = env.GITHUB_REPOSITORY_OWNER ?? "";
  const central = repositoryName(env.GITHUB_REPOSITORY, owner);
  const selected = env.SOURCES
    ? env.SOURCES.split(",").map((value) => value.trim())
    : Object.keys(sources);
  if (!env.APP_SLUG || !selected.every((source) => Object.hasOwn(sources, source)))
    throw new Error("invalid-scope");
  const repo = env.REPO?.trim();
  if (repo?.includes("/") && !repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`))
    throw new Error("wrong-owner");
  if (env.REPO && !repo) throw new Error("empty-repository");
  return {
    owner,
    central,
    bot: `${env.APP_SLUG}[bot]`,
    repo: repo ? repositoryName(repo.includes("/") ? repo : `${owner}/${repo}`, owner) : "",
    selected: [...new Set(selected)] as Source[],
    issueRules,
  };
}

interface Plan {
  changes: Change[];
  used: number;
}

type Log = (message: string) => void;
function store(path: string, plan: Plan, output: string, log: Log) {
  writeFileSync(path, JSON.stringify(plan), { mode: 0o600, flag: "wx" });
  const repos = [...new Set(plan.changes.map((change) => change.repo))];
  const names = repos.map((repo) => repo.split("/")[1]);
  for (const name of [...repos, ...names]) log(`::add-mask::${name}`);
  appendFileSync(output, `repositories=${names.join(",")}\n`);
}

function configuration(env: NodeJS.ProcessEnv) {
  const { PHASE: phase, TRIAGE_TOKEN: token, RUNNER_TEMP: temp, GITHUB_OUTPUT: output } = env;
  if (!token || !temp || !output || (phase !== "plan" && phase !== "apply"))
    throw new Error("invalid-configuration");
  const limits = {
    floor: positive(env.TRIAGE_MIN_REMAINING, defaults.floor),
    requests: positive(env.TRIAGE_MAX_REQUESTS, defaults.requests),
    pages: positive(env.TRIAGE_MAX_PAGES, defaults.pages),
  };
  const path = join(temp, planFile);
  const plan: Plan =
    phase === "apply" ? JSON.parse(readFileSync(path, "utf8")) : { changes: [], used: 0 };
  return { path, output, token, limits, plan };
}

const warnings = {
  degraded: "Security triage has degraded sources. Check the step summary for coverage.",
  halted: "Security triage stopped at a request or quota budget. Retry after quota recovery.",
  conflict:
    "Security triage found a marker conflict. Check the recurring label and duplicate trackers.",
  failed:
    "Security triage could not apply all changes. Check the step summary and App permissions.",
};

function telemetry(phase: "plan" | "apply", log: Log) {
  const totals = { create: 0, update: 0, close: 0, noop: 0, skip: 0, conflict: 0 };
  const degraded = new Set<Source | "inventory">();
  const status = { budget_stopped: false, failed_writes: 0 };
  const report: Report = (...[action, source]) => {
    if (action === "degraded") degraded.add(source);
    else if (action === "failed") status.failed_writes++;
    else totals[action]++;
  };
  function failure(error: unknown) {
    if (error instanceof BudgetStop) status.budget_stopped = true;
    else if (error instanceof RequestError || error instanceof Incomplete) {
      if (!degraded.size) degraded.add("inventory");
    } else log("::error::Security triage failed. Check the configuration and App permissions.");
  }
  function summarize() {
    if (degraded.size) log(`::warning::${warnings.degraded}`);
    if (status.budget_stopped) log(`::warning::${warnings.halted}`);
    if (totals.conflict) log(`::warning::${warnings.conflict}`);
    if (status.failed_writes) log(`::warning::${warnings.failed}`);
    return JSON.stringify({
      [phase === "plan" ? "planned" : "applied"]: totals,
      degraded_sources: [...degraded].sort((a, b) => a.localeCompare(b)),
      ...status,
    });
  }
  return { report, failure, summarize, status };
}

export async function run(env: NodeJS.ProcessEnv, request: typeof fetch, log: Log) {
  const phase = env.PHASE === "apply" ? "apply" : "plan";
  const dryRun = env.DRY_RUN !== "false";
  const issueRules = phase === "plan" ? readTextRules(env.STANDARDS_DIR).issue : undefined;
  const metrics = telemetry(phase, log);
  let exit = 0;
  try {
    if (phase === "apply" && dryRun) throw new Error("dry-run");
    const { path, token, limits, output, plan } = configuration(env);
    const github = new GitHub(token, limits, request, plan.used);
    if (issueRules) {
      const changes = await collect(github, scope(env, issueRules), metrics.report);
      if (changes.length && !dryRun) store(path, { changes, used: github.used }, output, log);
    } else await apply(github, plan.changes, metrics.report);
  } catch (error) {
    metrics.failure(error);
    exit = 1;
  }
  const summary = metrics.summarize();
  log(summary);
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `## Security triage ${phase}${dryRun ? " (dry run)" : ""}\n\n\x60${summary}\x60\n`,
    );
  return metrics.status.failed_writes ? 1 : exit;
}

if (import.meta.main)
  process.exitCode = await run(process.env, fetch, (line) => process.stdout.write(`${line}\n`));
