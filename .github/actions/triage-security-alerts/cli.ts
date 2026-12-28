import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Source, sources } from "./alerts.ts";
import { BudgetStop, GitHub, RequestError } from "./github.ts";
import { publicSecret } from "./issues.ts";
import { Incomplete, identifier, repositoryName } from "./safety.ts";
import { apply, type Change, collect, type Report } from "./triage.ts";

const defaults = { floor: 400, requests: 300, pages: 10 };
const planFile = "security-triage.json";
const positive = (value: string | undefined, fallback: number) =>
  value ? identifier(Number(value)) : fallback;

function scope(env: NodeJS.ProcessEnv) {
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
  suppressed: "Public secret alerts were suppressed. Check the GitHub Security tab privately.",
  failed: "Security triage failed. Check the step summary and App permissions.",
};

function telemetry(phase: string, dryRun: boolean, log: Log) {
  const counts: Record<string, number> = {};
  const rows: string[] = [];
  const report: Report = (action, source, index, reason = "") => {
    counts[action] = (counts[action] ?? 0) + 1;
    if (action === publicSecret.action) return;
    log(JSON.stringify({ phase, dryRun, index, source, action, reason }));
    if (action !== "unchanged")
      rows.push(`| ${index || "org"} | ${source} | ${action} | ${reason} |`);
  };
  function annotate() {
    for (const [action, message] of Object.entries(warnings)) {
      if (counts[action]) log(`::warning::${message}`);
    }
    if (counts.suppressed) {
      log(JSON.stringify({ phase, dryRun, ...publicSecret, count: counts.suppressed }));
      rows.push(`| org | secret-scanning | ${publicSecret.action} | ${publicSecret.reason} |`);
      rows.push("", warnings.suppressed);
    }
  }
  return { counts, rows, report, annotate };
}

function failure(error: unknown, report: Report) {
  if (error instanceof BudgetStop) report("halted", "inventory", 0, error.message);
  else if (error instanceof RequestError || error instanceof Incomplete)
    report("degraded", "inventory", 0, error.message);
  else report("failed", "inventory", 0, "check-inputs-permissions-or-response");
}

export async function run(env: NodeJS.ProcessEnv, request: typeof fetch, log: Log) {
  const phase = env.PHASE === "apply" ? "apply" : "plan";
  const dryRun = env.DRY_RUN !== "false";
  const { counts, rows, report, annotate } = telemetry(phase, dryRun, log);
  let github: GitHub | undefined;
  let exit = 0;
  try {
    if (phase === "apply" && dryRun) throw new Error("dry-run");
    const { path, token, limits, output, plan } = configuration(env);
    github = new GitHub(token, limits, request, plan.used);
    if (phase === "apply") await apply(github, plan.changes, report);
    else {
      const changes = await collect(github, scope(env), report);
      if (changes.length && !dryRun) store(path, { changes, used: github.used }, output, log);
    }
  } catch (error) {
    failure(error, report);
    exit = 1;
  }
  annotate();
  const summary = { phase, dryRun, counts, requests: github?.used, remaining: github?.remaining };
  log(JSON.stringify(summary));
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      [
        `## Security triage ${phase}${dryRun ? " (dry run)" : ""}`,
        "",
        `\x60${JSON.stringify(summary)}\x60`,
        "",
        "| Repository index | Source | Action | Reason |",
        "| --- | --- | --- | --- |",
        ...rows,
        "",
      ].join("\n"),
    );
  return counts.failed ? 1 : exit;
}

if (import.meta.main)
  process.exitCode = await run(process.env, fetch, (line) => process.stdout.write(`${line}\n`));
