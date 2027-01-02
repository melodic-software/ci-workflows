import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { BudgetSpent, budgetedClient, pages } from "../_shared/github-rest.mjs";
import { evaluate, refPath } from "./evaluate.mjs";
import { excluded, maxDeletes } from "./rules.mjs";
import { describePlan, describeRemoval } from "./summary.mjs";

export function client(
  env,
  { pace = () => delay(200), dryRun = true, budget = Number(env.CALL_BUDGET ?? 600) } = {},
) {
  const rest = budgetedClient(env, { budget, pace });
  const call = async (method, path, body) => {
    const isRead = method === "GET" || (path === "/graphql" && /^query\b/.test(body?.query));
    if (dryRun && !isRead) throw new Error(`dry-run refuses ${method} ${path}`);
    const json = await rest(method, path, body);
    if (path === "/graphql" && (json?.errors?.length || !json?.data)) {
      throw new Error(
        `POST /graphql: ${json?.errors?.map((e) => e.message).join("; ") || "no data"}`,
      );
    }
    return json;
  };
  call.remaining = rest.remaining;
  return call;
}

const readTip = (call, repo, name) => call("GET", `/repos/${repo}/git/ref/heads/${refPath(name)}`);

async function stillDeletable(call, { repo, owner }, { name, sha }) {
  const ref = await readTip(call, repo, name);
  if (ref?.object?.sha !== sha)
    return `the tip moved to ${ref?.object?.sha ?? "nothing"} since the listing`;
  const from = await call(
    "GET",
    `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${name}`)}&per_page=1`,
  );
  if (!Array.isArray(from) || from.length > 0) return "a pull request from it is open";
  const into = await call(
    "GET",
    `/repos/${repo}/pulls?state=open&base=${encodeURIComponent(name)}&per_page=1`,
  );
  if (!Array.isArray(into) || into.length > 0) return "a pull request into it is open";
  return null;
}

export const ZERO_OID = "0".repeat(40);

export const DELETE_REF = `mutation($repositoryId: ID!, $name: GitRefname!, $beforeOid: GitObjectID!, $afterOid: GitObjectID!) {
  updateRefs(input: { repositoryId: $repositoryId, refUpdates: [{ name: $name, beforeOid: $beforeOid, afterOid: $afterOid }] }) { clientMutationId }
}`;

const deleteRef = (call, repositoryId, { name, sha }) =>
  call("POST", "/graphql", {
    query: DELETE_REF,
    variables: { repositoryId, name: `refs/heads/${name}`, beforeOid: sha, afterOid: ZERO_OID },
  });

const CALLS_PER_DELETE = 5;
export const deleteBudget = (deletes) => 1 + deletes * CALLS_PER_DELETE;

const RULES = new Set([
  "lane-issue-closed",
  "pr-merged",
  "pr-merged-no-commits-ahead",
  "pr-closed",
]);
const SHA = /^[0-9a-f]{40}$/;
const issueRef = (value) => value === null || (Number.isSafeInteger(value) && value > 0);

const printLine = (line) => process.stdout.write(`${line}\n`);

const isDryRun = (env) => env.DRY_RUN !== "false";

const checkRepo = (repo) => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? ""))
    throw new Error("REPOSITORY is not owner/repo");
  return repo;
};

async function readDefaultBranch(call, repo) {
  const repository = await call("GET", `/repos/${repo}`);
  const defaultBranch = repository?.default_branch;
  if (typeof defaultBranch !== "string" || defaultBranch === "")
    throw new Error("the default branch could not be read");
  return { defaultBranch, repositoryId: repository.node_id };
}

function limitReads(call, limit) {
  let used = 0;
  return async (method, path, body) => {
    if (used >= limit) throw new BudgetSpent(`the evaluation share of ${limit} calls is spent`);
    used += 1;
    return call(method, path, body);
  };
}

const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));

function rotate(branches, evalLimit, runNumber) {
  if (branches.length === 0) return [];
  const stride = Number.isFinite(evalLimit) ? Math.max(1, Math.floor(evalLimit / 4)) : 0;
  let step = stride % branches.length;
  while (stride > 0 && branches.length > 1 && gcd(step, branches.length) !== 1) step += 1;
  const start = ((Number.parseInt(runNumber ?? "", 10) || 0) * step) % branches.length;
  return [...branches.slice(start), ...branches.slice(0, start)];
}

async function evaluateBranch(read, context, branch) {
  const { name } = branch;
  const sha = branch.commit?.sha;
  const skip = excluded(name, context.defaultBranch);
  if (skip) return { name, sha, verdict: "excluded", reason: skip };
  try {
    const found = await evaluate(read, context, { name, sha, protected: branch.protected });
    return { name, sha, ...found };
  } catch (error) {
    if (error instanceof BudgetSpent) return null;
    return { name, sha, verdict: "report", reason: `a read failed: ${error.message}` };
  }
}

async function evaluateBranches(read, context, branches, cap) {
  const results = [];
  let found = 0;
  for (const branch of branches) {
    const result = cap > 0 && found >= cap ? null : await evaluateBranch(read, context, branch);
    if (result === null) break;
    if (result.verdict === "delete") found += 1;
    results.push(result);
  }
  return { results, unevaluated: branches.length - results.length };
}

export async function plan(env, { call, log = printLine }) {
  const repo = checkRepo(env.REPOSITORY);
  const dryRun = isDryRun(env);
  const owner = repo.split("/")[0];
  const cap = maxDeletes(env.MAX_DELETES_PER_RUN);
  const evalLimit = (call.remaining?.() ?? Number.POSITIVE_INFINITY) - deleteBudget(cap);
  if (evalLimit <= 0)
    throw new Error(`the call budget does not cover ${cap} deletes and any reads`);
  const read = limitReads(call, evalLimit);
  const { defaultBranch } = await readDefaultBranch(read, repo);
  const branches = await pages(read, `/repos/${repo}/branches`);
  const { results, unevaluated } = await evaluateBranches(
    read,
    { repo, owner, defaultBranch },
    rotate(branches, evalLimit, env.GITHUB_RUN_NUMBER),
    cap,
  );

  const candidates = results.filter((r) => r.verdict === "delete");
  const withinCap = candidates.slice(0, cap);
  const planned = withinCap.map(({ name, sha, rule, issue, pr }) => ({
    name,
    sha,
    rule,
    issue: issue ?? null,
    pr: pr ?? null,
  }));
  log(
    `${dryRun ? "dry-run: would delete" : "will delete"} ${planned.length} of ${candidates.length} deletable branch(es) (cap ${cap}); ${branches.length} branch(es) listed`,
  );
  const listed = branches.length;
  return {
    dryRun,
    results,
    candidates,
    planned,
    unevaluated,
    list: { repo, planned },
    summary: describePlan({ dryRun, cap, results, planned, unevaluated, listed }),
  };
}

export function readList(list, { repo, cap, defaultBranch }) {
  if (list?.repo !== repo) throw new Error("the candidate list is for another repository");
  if (!Array.isArray(list.planned)) throw new Error("the candidate list has no planned array");
  if (list.planned.length > cap)
    throw new Error(
      `the candidate list holds ${list.planned.length} branches, over the cap of ${cap}`,
    );
  const names = new Set();
  for (const c of list.planned) {
    const ok =
      typeof c?.name === "string" &&
      c.name !== "" &&
      !excluded(c.name, defaultBranch) &&
      !names.has(c.name) &&
      SHA.test(c.sha ?? "") &&
      RULES.has(c.rule) &&
      issueRef(c.issue) &&
      issueRef(c.pr);
    if (!ok)
      throw new Error(
        `the candidate list holds an entry the delete stage refuses: ${JSON.stringify(c)}`,
      );
    names.add(c.name);
  }
  return list.planned;
}

async function deleteCandidate(options, target, candidate) {
  const { call, clock, append } = options;
  const { context, repositoryId } = target;
  const { repo } = context;
  const { name: branch, sha, rule, issue, pr } = candidate;
  const entry = { repo, branch, sha, rule, issue, pr, deletedAt: clock() };
  append(entry);
  try {
    await deleteRef(call, repositoryId, candidate);
    return { entry };
  } catch (error) {
    const tip = await readTip(call, repo, branch).catch(() => undefined);
    const tipSha = tip?.object?.sha;
    const tipMoved = tip !== undefined && tipSha !== sha;
    const reason = tipMoved
      ? `the tip moved to ${tipSha ?? "nothing"} before the delete; GitHub refused it`
      : `the delete failed: ${error.message}`;
    if (typeof tipSha === "string") {
      append({ repo, branch, sha, notDeletedAt: clock(), reason });
    }
    return { reason, failed: !tipMoved };
  }
}

async function removeCandidate(options, target, candidate) {
  let reason;
  try {
    reason = await stillDeletable(options.call, target.context, candidate);
  } catch (error) {
    reason = `a re-read failed: ${error.message}`;
  }
  return reason ? { reason } : deleteCandidate(options, target, candidate);
}

export async function remove(env, options) {
  const { call, list, log = printLine } = options;
  const repo = checkRepo(env.REPOSITORY);
  const dryRun = isDryRun(env);
  const cap = maxDeletes(env.MAX_DELETES_PER_RUN);
  const { defaultBranch, repositoryId } = await readDefaultBranch(call, repo);
  if (typeof repositoryId !== "string" || repositoryId === "")
    throw new Error("the repository id could not be read");
  const planned = readList(list, { repo, cap, defaultBranch });
  const context = { repo, owner: repo.split("/")[0], defaultBranch };
  log(`${dryRun ? "dry-run: would delete" : "deleting"} up to ${planned.length} listed branch(es)`);

  const deleted = [];
  const skipped = [];
  let failed = 0;
  for (const candidate of dryRun ? [] : planned) {
    const outcome = await removeCandidate(options, { context, repositoryId }, candidate);
    if (outcome.entry) deleted.push(outcome.entry);
    else skipped.push({ ...candidate, reason: outcome.reason });
    if (outcome.failed) failed += 1;
  }
  return {
    dryRun,
    planned,
    deleted,
    skipped,
    failed,
    summary: describeRemoval({ dryRun, planned, deleted, skipped }),
  };
}

async function main(env = process.env) {
  const dryRun = isDryRun(env);
  const summarize = (text) => {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
    else printLine(text);
  };
  if (env.STAGE === "plan") {
    const result = await plan(env, { call: client(env, { dryRun: true }) });
    writeFileSync(env.CANDIDATES_PATH, `${JSON.stringify(result.list)}\n`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `planned=${result.planned.length}\n`);
    summarize(result.summary);
    return;
  }
  if (env.STAGE !== "delete") throw new Error("STAGE is not plan or delete");
  const list = JSON.parse(readFileSync(env.CANDIDATES_PATH, "utf8"));
  const deletes = Array.isArray(list?.planned) ? list.planned.length : 0;
  const result = await remove(env, {
    call: client(env, { dryRun, budget: deleteBudget(deletes) }),
    clock: () => new Date().toISOString(),
    list,
    append: (entry) => {
      const line = `${JSON.stringify(entry)}\n`;
      appendFileSync(env.LEDGER_PATH, line);
      if (env.GITHUB_STEP_SUMMARY)
        appendFileSync(env.GITHUB_STEP_SUMMARY, `ledger: \`${line.trim()}\`\n\n`);
    },
  });
  summarize(result.summary);
  if (result.failed > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    printLine(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
