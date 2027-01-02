import type { IssueTextRules } from "#automation-core/text-rules";

import { type Alert, type Feed, normalize, type Source, sources } from "./alerts.ts";
import { BudgetStop, type GitHub, RequestError } from "./github.ts";
import {
  canTrack,
  type Decision,
  type Issue,
  plan,
  previousEvidence,
  recurring,
} from "./issues.ts";
import { privateScan } from "./private-scan.ts";
import { Incomplete, identifier, list, record, repositoryName } from "./safety.ts";

export type Change = { repo: string; source: Source; private: boolean } & Extract<
  Decision,
  { action: "create" | "update" | "close" }
>;
interface Scope {
  owner: string;
  central: string;
  bot: string;
  repo: string;
  selected: Source[];
  issueRules: IssueTextRules;
}
export type Report = (
  ...event: [Decision["action"] | "failed"] | ["degraded", Source | "inventory"]
) => void;
type Repository = { repo: string; branch: string; private: boolean };
type Findings = Map<string, { alerts: Alert[]; incomplete?: boolean }>;

function isPrivate(item: Record<string, unknown>) {
  if (typeof item.private !== "boolean") throw new Incomplete("invalid-visibility");
  return item.private && (item.visibility === undefined || item.visibility === "private");
}

function repository(row: unknown, scope: Scope) {
  const item = record(row);
  if (item.archived || item.disabled) return;
  if (typeof item.has_issues !== "boolean") throw new Incomplete("invalid-inventory");
  if (!item.has_issues) return;
  const repo = repositoryName(item.full_name, scope.owner);
  if (scope.repo && repo.toLowerCase() !== scope.repo.toLowerCase()) return;
  if (typeof item.default_branch !== "string" || !item.default_branch)
    throw new Incomplete("invalid-inventory");
  return { repo, branch: item.default_branch, private: isPrivate(item) };
}

async function repositories(rows: unknown[], scope: Scope, report: Report) {
  const targets = new Map<string, Repository>();
  for (const row of rows) {
    const target = await attempt(
      () => repository(row, scope),
      () => report("degraded", "inventory"),
    );
    if (target) targets.set(target.repo, target);
  }
  if (!targets.size) throw new Incomplete("no-targets");
  return [...targets.values()];
}

function issue(row: unknown): Issue {
  const item = record(row);
  const user = record(item.user);
  if (
    (typeof item.body !== "string" && item.body !== null) ||
    typeof user.login !== "string" ||
    typeof user.type !== "string" ||
    item.state !== "open"
  )
    throw new Incomplete("invalid-issue");
  const labels = list(item.labels).map((label) => {
    const { name } = record(label);
    if (typeof name !== "string") throw new Incomplete("invalid-label");
    return { name };
  });
  return {
    number: identifier(item.number),
    state: item.state,
    body: item.body,
    labels,
    user: { login: user.login, type: user.type },
    pull_request: item.pull_request,
  };
}

async function fetchAlerts(
  github: GitHub,
  scope: Scope,
  feed: Feed,
  degraded: () => void,
  repo = scope.repo,
) {
  const target = repo ? `repos/${repo}` : `orgs/${scope.owner}`;
  const secretFilter = feed === "secret-scanning" ? "&hide_secret=true" : "";
  const rows = await github.pages(`/${target}/${feed}/alerts?state=open${secretFilter}`);
  const results: Findings = new Map();
  for (const row of rows) {
    const name =
      repo ||
      (await attempt(
        () => repositoryName(record(record(row).repository).full_name, scope.owner),
        degraded,
      ));
    if (!name) continue;
    const key = name.toLowerCase();
    const group = results.get(key) ?? { alerts: [] };
    const alerts = await attempt(
      () => normalize(feed, row),
      () => {
        group.incomplete = true;
      },
    );
    if (alerts) group.alerts.push(...alerts);
    results.set(key, group);
  }
  return results;
}

async function attempt<T>(read: () => T | Promise<T>, reportFailure: () => void) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof BudgetStop) throw error;
    if (error instanceof RequestError || error instanceof Incomplete) {
      reportFailure();
      return undefined;
    }
    throw error;
  }
}

function alertsFor(
  found: Findings | undefined,
  repo: string,
  source: Source,
  degraded: () => void,
) {
  if (!found) return;
  const group = found.get(repo.toLowerCase());
  if (group?.incomplete) {
    degraded();
    return;
  }
  return group?.alerts.filter((alert) => alert.source === source) ?? [];
}

interface Context {
  github: GitHub;
  scope: Scope;
  target: Repository;
  issues: Issue[];
}

async function readScan({ github, scope, target }: Context, degraded: () => void) {
  const scan = await attempt(
    () => privateScan(github, target.repo, target.branch, scope.central),
    degraded,
  );
  if (scan && !scan.complete) degraded();
  return scan;
}

async function snapshot(
  context: Context,
  source: Source,
  feedResults: Findings | undefined,
  degraded: () => void,
) {
  const { github, scope, target, issues } = context;
  const { repo } = target;
  const identity = { source, repo, bot: scope.bot, private: target.private };
  const feed = sources[source].feed;
  const prior = previousEvidence(identity, issues);
  const privateSource = source === "opengrep" && target.private;
  const scan = privateSource ? await readScan(context, degraded) : undefined;

  const select = (found: Findings | undefined) => alertsFor(found, repo, source, degraded);
  let alerts = select(feedResults);
  const hadApiAlerts = prior.tracked && (!privateSource || prior.alerts);
  if (hadApiAlerts && alerts?.length === 0 && !scope.repo) {
    feedResults = await attempt(() => fetchAlerts(github, scope, feed, degraded, repo), degraded);
    alerts = select(feedResults);
  }
  const usableScan = scan?.complete || scan?.count;
  if (!alerts && (!usableScan || hadApiAlerts)) return;
  if (privateSource && !scan && (!alerts?.length || prior.scan)) return;
  return plan({ ...identity, issues, alerts: alerts ?? [], scan }, scope.issueRules);
}

async function fetchFeeds(github: GitHub, scope: Scope, targets: Repository[], report: Report) {
  const feeds = new Map<Feed, Findings | undefined>();
  for (const source of scope.selected) {
    if (!targets.some((target) => canTrack(source, target.private))) continue;
    const feed = sources[source].feed;
    if (!feeds.has(feed)) {
      const degraded = () => {
        for (const affected of scope.selected.filter((s) => sources[s].feed === feed))
          report("degraded", affected);
      };
      feeds.set(feed, await attempt(() => fetchAlerts(github, scope, feed, degraded), degraded));
    }
  }
  return feeds;
}

async function readIssues(github: GitHub, repo: string, bot: string, degraded: () => void) {
  const rows = await attempt(
    () => github.pages(`/repos/${repo}/issues?state=open&creator=${encodeURIComponent(bot)}`),
    degraded,
  );
  if (!rows) return;
  const issues: Issue[] = [];
  for (const row of rows) {
    const parsed = await attempt(() => issue(row), degraded);
    if (parsed) issues.push(parsed);
  }
  return { issues, complete: issues.length === rows.length };
}

async function collectTarget(
  github: GitHub,
  scope: Scope,
  target: Repository,
  feeds: Map<Feed, Findings | undefined>,
  report: Report,
) {
  const { repo } = target;
  const tracked = (source: Source) => canTrack(source, target.private);
  const existing = scope.selected.some(tracked)
    ? await readIssues(github, repo, scope.bot, () => report("degraded", "inventory"))
    : undefined;
  const changes: Change[] = [];
  let decisions = 0;
  for (const source of scope.selected) {
    if (!tracked(source) || !existing) {
      report("skip");
      continue;
    }
    const decision = await snapshot(
      { github, scope, target, issues: existing.issues },
      source,
      feeds.get(sources[source].feed),
      () => report("degraded", source),
    );
    if (!decision || (decision.action === "create" && !existing.complete)) {
      report("skip");
      continue;
    }
    decisions++;
    report(decision.action);
    if (decision.action === "create" || decision.action === "update" || decision.action === "close")
      changes.push({ ...decision, repo, source, private: target.private });
  }
  return { decisions, changes };
}

export async function collect(github: GitHub, scope: Scope, report: Report) {
  await github.checkQuota();
  const inventory = await github.pages("/installation/repositories", "repositories");
  const targets = await repositories(inventory, scope, report);
  const feeds = await fetchFeeds(github, scope, targets, report);
  const changes: Change[] = [];
  let decisions = 0;
  for (const target of targets) {
    const result = await collectTarget(github, scope, target, feeds, report);
    decisions += result.decisions;
    changes.push(...result.changes);
  }
  if (feeds.size && !decisions) throw new Incomplete("no-usable-sources");
  if (changes.length) github.reserve(1);
  return changes;
}

async function publish(github: GitHub, change: Change) {
  const root = `/repos/${change.repo}/issues`;
  if (change.action === "create") {
    return github.write("POST", root, {
      title: change.title,
      body: change.body,
      labels: [recurring],
      type: "Task",
    });
  }
  const issue = `${root}/${change.number}`;
  if (change.action === "update") return github.write("PATCH", issue, { body: change.body });
  const closeRequests = 2;
  github.reserve(closeRequests);
  await github.write("PATCH", issue, {
    state: "closed",
    state_reason: "completed",
    body: change.body,
  });
  await github.write("POST", `${issue}/comments`, {
    body: `All ${sources[change.source].name} alerts are now resolved or dismissed.`,
  });
}

export async function apply(github: GitHub, changes: Change[], report: Report) {
  await github.checkQuota();
  for (const change of changes) {
    await attempt(
      async () => {
        const publicChange = typeof change.private === "boolean" && !change.private;
        if (!publicChange || change.source === "secret-scanning") {
          const current = record(await github.get(`/repos/${change.repo}`));
          if (current.full_name !== change.repo) throw new Incomplete("repository-changed");
          if (!isPrivate(current)) return report("skip");
        }
        await publish(github, change);
        report(change.action);
      },
      () => report("failed"),
    );
  }
}
