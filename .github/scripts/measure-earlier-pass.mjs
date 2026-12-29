import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

const USAGE =
  "Usage: node .github/scripts/measure-earlier-pass.mjs <owner/repo> <first day, YYYY-MM-DD> <days>";
const WORKFLOW = "pr-require-checks.yml";
const DEDICATED_LOOKUP_JOB = "Detect Earlier Pass";
const REUSE_LOOKUP_JOBS = new Set([DEDICATED_LOOKUP_JOB, "Detect Changes"]);
const STANDARDS = "melodic-software/standards";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SCHEDULE_GRACE_DAYS = 7;
const MAX_AGE = 60 * MINUTE;
const PAGE = 100;
const SECOND = 1000;
const MAX_RESULTS = 1000;

// https://docs.github.com/en/billing/reference/actions-runner-pricing
const DOLLARS_PER_MINUTE = { "ubuntu-slim": 0.002, "ubuntu-24.04": 0.006 };

const RULE = { minReused: 20, minNetShare: 0.1, maxDays: 14 };

const time = (value) => Date.parse(value);
const sum = (values) => values.reduce((total, value) => total + value, 0);
const dollars = (value) => Number(value.toFixed(3));

export function quantile(values, share) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
}

export function jobCost(jobs) {
  const cost = { dollars: 0, billedMinutes: 0, ownMinutes: 0 };
  for (const job of jobs) {
    if (job.conclusion === "skipped" || !job.completed_at) continue;
    const minutes = Math.ceil((time(job.completed_at) - time(job.started_at)) / MINUTE);
    const rate = job.labels.map((label) => DOLLARS_PER_MINUTE[label]).find(Boolean);
    if (rate) {
      cost.billedMinutes += minutes;
      cost.dollars += minutes * rate;
    } else {
      cost.ownMinutes += minutes;
    }
  }
  return cost;
}

const ran = (job) => job.conclusion !== "skipped";
const nameInGate = (job) => job.name.replace(/^CI \/ /u, "");
const isReuseLookup = (job) => REUSE_LOOKUP_JOBS.has(nameInGate(job));
const isDedicatedLookup = (job) => nameInGate(job) === DEDICATED_LOOKUP_JOB;

export const isReused = (jobs) =>
  jobs.some((job) => isReuseLookup(job) && job.conclusion === "success") &&
  jobs.filter(ran).every((job) => isReuseLookup(job) || job.name === "CI Status");

const selfWorkflowPath = (entry, ownPrefix, ownSha) => {
  if (!ownPrefix || !entry.path.startsWith(ownPrefix) || !ownSha || entry.sha !== ownSha) {
    return null;
  }
  const at = entry.path.lastIndexOf("@");
  const full = at === -1 ? entry.path : entry.path.slice(0, at);
  return full.slice(ownPrefix.length);
};

const normalizeReferencedWorkflow = (entry, ownPrefix, ownSha) => {
  const selfPath = selfWorkflowPath(entry, ownPrefix, ownSha);
  if (selfPath) return `${ownPrefix}${selfPath}@self`;
  return `${entry.path} ${entry.sha}`;
};

export function refusals({
  repo,
  queueRun,
  base,
  earlier,
  commitRuns,
  tips,
  standardsPushes,
  files,
}) {
  if (!earlier) return ["no run"];
  const start = time(earlier.created_at);
  const queued = time(queueRun.created_at);
  const firstRun = Math.min(...commitRuns.map((run) => time(run.created_at)));
  const ownPrefix = repo ? `${repo}/` : "";
  const earlierTestedSha = /^([0-9a-f]{40}): /u.exec(earlier.display_title ?? "")?.[1] ?? "";
  const versions = (run, ownSha) =>
    run.referenced_workflows
      .map((entry) => normalizeReferencedWorkflow(entry, ownPrefix, ownSha))
      .sort()
      .join();
  const tested = tips.filter((tip) => time(tip.timestamp) <= firstRun).at(-1)?.after;
  const watchedWorkflows = [
    `.github/workflows/${WORKFLOW}`,
    ...(queueRun.referenced_workflows ?? []).flatMap((entry) => {
      const selfPath = selfWorkflowPath(entry, ownPrefix, queueRun.head_sha ?? "");
      return selfPath ? [selfPath] : [];
    }),
  ];
  return Object.entries({
    "not passed": earlier.conclusion !== "success",
    "started again": earlier.run_attempt !== 1,
    "too old": queued - start > MAX_AGE,
    "other base": tested !== base,
    "shared workflows":
      versions(earlier, earlierTestedSha) !== versions(queueRun, queueRun.head_sha ?? ""),
    standards: standardsPushes.some(
      (push) => time(push.timestamp) >= start && time(push.timestamp) < queued,
    ),
    "changes the workflow": watchedWorkflows.some((path) => files.includes(path)),
  })
    .filter(([, applies]) => applies)
    .map(([reason]) => reason);
}

function nextDailyRuns(reused, dailyRuns) {
  const finished = dailyRuns
    .filter((run) => run.status === "completed" && run.conclusion !== "cancelled")
    .sort((a, b) => time(a.created_at) - time(b.created_at));
  return reused.map(({ run }) => ({
    reused: run.html_url,
    daily: finished.find((daily) => time(daily.created_at) >= time(run.updated_at)),
  }));
}

function expectedNetShare(entries) {
  const billed = entries.filter((entry) => entry.cost.dollars > 0);
  const lookup = DOLLARS_PER_MINUTE["ubuntu-slim"];
  const saved = billed.map((entry) =>
    entry.refusals.length === 0 ? entry.cost.dollars - 2 * lookup : -lookup,
  );
  return billed.length > 0 ? sum(saved) / sum(billed.map((entry) => entry.cost.dollars)) : 0;
}

export function verdict({ reused, notCovered, suspects, netShare, days }) {
  if (suspects > 0) {
    return "read: a daily run after a reused merge failed or was started again; drop if that merge made it fail";
  }
  if (reused < RULE.minReused) {
    return days < RULE.maxDays
      ? `extend: measure ${RULE.maxDays} days`
      : `drop: fewer than ${RULE.minReused} reused runs in ${RULE.maxDays} days`;
  }
  if (notCovered > 0) return "wait: no daily run on main yet after a reused merge";
  return netShare >= RULE.minNetShare
    ? "keep"
    : `drop: saves less than ${RULE.minNetShare * 100}% of the queue cost`;
}

export function summarize({ entries, dailyRuns, queueMinutes, days }) {
  const reused = entries.filter((entry) => entry.reused);
  const passedEarlier = entries.filter(({ earlier }) => earlier?.conclusion === "success");
  const cost = (list) => sum(list.map((entry) => entry.cost.dollars));
  const saved = sum(reused.map((entry) => entry.earlierCost.dollars)) - cost(reused);
  const lookups = sum(
    entries
      .filter((entry) => !entry.reused)
      .map((entry) => jobCost(entry.jobs.filter(isDedicatedLookup)).dollars),
  );
  const withoutReuse = cost(entries) + saved - lookups;
  const net = saved - lookups;
  const next = nextDailyRuns(reused, dailyRuns);
  const suspects = next.filter(
    ({ daily }) => daily && (daily.conclusion !== "success" || daily.run_attempt > 1),
  );
  const eligible = entries.filter((entry) => entry.refusals.length === 0);
  const failed = passedEarlier.filter(({ run }) =>
    ["failure", "timed_out"].includes(run.conclusion),
  );
  const count = {};
  for (const reason of entries.flatMap((entry) => entry.refusals)) {
    count[reason] = (count[reason] ?? 0) + 1;
  }
  const facts = {
    reused: reused.length,
    notCovered: next.filter(({ daily }) => !daily).length,
    suspects: suspects.length,
    netShare: withoutReuse > 0 ? net / withoutReuse : 0,
    days,
  };
  return {
    queueRuns: entries.length,
    reusedRuns: reused.length,
    billedMinutes: sum(entries.map((entry) => entry.cost.billedMinutes)),
    minutesOnOwnRunners: sum(entries.map((entry) => entry.cost.ownMinutes)),
    billedDollars: dollars(cost(entries)),
    netSavedDollars: dollars(net),
    netSavedShare: dollars(facts.netShare),
    queueRunMinutes: {
      full: durations(entries.filter((entry) => !entry.reused)),
      reused: durations(reused),
    },
    minutesInQueue: spread(queueMinutes),
    failedAfterPassedPullRequest: failed.map((entry) => ({
      run: entry.run.html_url,
      failed: entry.jobs.filter((job) => job.conclusion === "failure").map((job) => job.name),
      refusals: entry.refusals,
    })),
    estimate: {
      eligibleRuns: eligible.length,
      eligibleAndFailed: eligible.filter((entry) => failed.includes(entry)).length,
      netShare: dollars(expectedNetShare(entries)),
      refusals: count,
    },
    suspects: suspects.map(({ reused: run, daily }) => ({
      reused: run,
      failed: daily.html_url,
    })),
    verdict: verdict(facts),
  };
}

const spread = (values) => ({
  median: quantile(values, 0.5),
  p90: quantile(values, 0.9),
});

const durations = (entries) =>
  spread(
    entries
      .filter(({ run }) => run.conclusion === "success")
      .map(({ run }) => minutesBetween(run.created_at, run.updated_at)),
  );

const minutesBetween = (from, to) => Number(((time(to) - time(from)) / MINUTE).toFixed(1));

export function minutesInQueue(pulls) {
  return pulls.flatMap(({ mergedAt, timelineItems }) => {
    const added = timelineItems.nodes.filter((item) => time(item.createdAt) <= time(mergedAt));
    return mergedAt && added.length > 0 ? [minutesBetween(added.at(-1).createdAt, mergedAt)] : [];
  });
}

let calls = 0;

function gh(...args) {
  calls += 1;
  return JSON.parse(
    execFileSync("gh", ["api", ...args], {
      encoding: "utf8",
      maxBuffer: 2 ** 28,
    }),
  );
}

const searchRuns = (repo, event) => (window, page) =>
  gh(
    `repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=${event}&created=${window}&per_page=${PAGE}&page=${page}`,
  );

export function readRuns(search, from, to) {
  const window = `${new Date(from).toISOString()}..${new Date(to).toISOString()}`;
  const runs = [];
  for (let page = 1; ; page += 1) {
    const answer = search(window, page);
    if (page === 1 && answer.total_count >= MAX_RESULTS) {
      const middle = Math.floor((from + to) / 2 / SECOND) * SECOND;
      return [...readRuns(search, middle + SECOND, to), ...readRuns(search, from, middle)];
    }
    runs.push(...answer.workflow_runs);
    if (answer.workflow_runs.length < PAGE) return runs;
  }
}

const readPushes = (repo) =>
  gh(
    "--paginate",
    "--slurp",
    `repos/${repo}/activity?ref=refs%2Fheads%2Fmain&time_period=month&per_page=${PAGE}`,
  )
    .flat()
    .sort((a, b) => time(a.timestamp) - time(b.timestamp));

function readPulls(repo, numbers) {
  const [owner, name] = repo.split("/");
  const pulls = new Map();
  for (let index = 0; index < numbers.length; index += 40) {
    const fields = numbers
      .slice(index, index + 40)
      .map(
        (number) =>
          `p${number}: pullRequest(number: ${number}) { headRefName mergedAt files(first: 100) { nodes { path } } timelineItems(last: 40, itemTypes: ADDED_TO_MERGE_QUEUE_EVENT) { nodes { ... on AddedToMergeQueueEvent { createdAt } } } }`,
      )
      .join(" ");
    const { data } = gh(
      "graphql",
      "-f",
      `query={ repository(owner: "${owner}", name: "${name}") { ${fields} } }`,
    );
    for (const [alias, pull] of Object.entries(data.repository)) pulls.set(alias.slice(1), pull);
  }
  return pulls;
}

const readJobs = (repo, run) =>
  gh(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=${PAGE}`).jobs;

function measure(repo, from, days) {
  const to = Math.min(from + days * DAY, Date.now());
  const queueRuns = readRuns(searchRuns(repo, "merge_group"), from, to).filter(
    (run) => run.status === "completed",
  );
  const pullRuns = readRuns(searchRuns(repo, "pull_request"), from - DAY, to);
  const dailyRuns = readRuns(
    searchRuns(repo, "schedule"),
    from,
    Math.min(to + SCHEDULE_GRACE_DAYS * DAY, Date.now()),
  );
  const tips = readPushes(repo);
  const standardsPushes = readPushes(STANDARDS);
  const groups = queueRuns.map((run) => /pr-(\d+)-([0-9a-f]{40})$/u.exec(run.head_branch));
  const pulls = readPulls(repo, [...new Set(groups.map(([, number]) => number))]);
  const entries = queueRuns.map((run, index) => {
    const [, number, base] = groups[index];
    const pull = pulls.get(number);
    const earlier = pullRuns
      .filter(
        (other) =>
          other.head_branch === pull.headRefName && time(other.created_at) < time(run.created_at),
      )
      .sort((a, b) => b.run_number - a.run_number)[0];
    const jobs = readJobs(repo, run);
    const reused = isReused(jobs);
    return {
      run,
      jobs,
      reused,
      earlier,
      cost: jobCost(jobs),
      earlierCost: reused ? jobCost(readJobs(repo, earlier)) : null,
      refusals: refusals({
        repo,
        queueRun: run,
        base,
        earlier,
        commitRuns: pullRuns.filter((other) => other.head_sha === earlier?.head_sha),
        tips,
        standardsPushes,
        files: pull.files.nodes.map((file) => file.path),
      }),
    };
  });
  return summarize({
    entries,
    dailyRuns,
    queueMinutes: minutesInQueue([...pulls.values()]),
    days: Math.round((to - from) / DAY),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [repo, firstDay, days] = process.argv.slice(2);
  const from = time(`${firstDay}T00:00:00Z`);
  if (/^[\w.-]+\/[\w.-]+$/u.test(repo ?? "") && from < Date.now() && Number(days) > 0) {
    const result = {
      repo,
      firstDay,
      ...measure(repo, from, Number(days)),
      calls,
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 1;
  }
}
