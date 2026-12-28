import { type Alert, type Feed, normalize, type Source, sources } from "./alerts.ts";
import { BudgetStop, type GitHub, RequestError } from "./github.ts";
import {
  canTrack,
  type Decision,
  type Issue,
  plan,
  previousEvidence,
  publicSecret,
  recurring,
} from "./issues.ts";
import { privateScan } from "./private-scan.ts";
import { Incomplete, identifier, list, record, repositoryName } from "./safety.ts";

export type Change = { repo: string; source: Source; index: number } & Exclude<
  Decision,
  { action: "conflict" | "unchanged" | "suppressed" }
>;
interface Scope {
  owner: string;
  central: string;
  bot: string;
  repo: string;
  selected: Source[];
}
export type Report = (
  action: string,
  source: Source | "inventory",
  index: number,
  reason?: string,
) => void;
type Repository = { index: number; repo: string; branch: string; private: boolean };
type Findings = Map<string, { alerts: Alert[]; failure?: string }>;

function isPrivate(item: Record<string, unknown>) {
  if (typeof item.private !== "boolean") throw new Incomplete("invalid-visibility");
  return item.private && (item.visibility === undefined || item.visibility === "private");
}

function repository(row: unknown, scope: Scope, index: number) {
  const item = record(row);
  if (item.archived || item.disabled) return;
  if (typeof item.has_issues !== "boolean") throw new Incomplete("invalid-inventory");
  if (!item.has_issues) return;
  const repo = repositoryName(item.full_name, scope.owner);
  if (scope.repo && repo.toLowerCase() !== scope.repo.toLowerCase()) return;
  if (typeof item.default_branch !== "string" || !item.default_branch)
    throw new Incomplete("invalid-inventory");
  return { index, repo, branch: item.default_branch, private: isPrivate(item) };
}

async function repositories(rows: unknown[], scope: Scope, report: Report) {
  const targets = new Map<string, Repository>();
  for (const [offset, row] of rows.entries()) {
    const index = offset + 1;
    const target = await attempt(
      () => repository(row, scope, index),
      (reason) => report("degraded", "inventory", index, reason),
    );
    if (target) targets.set(target.repo, target);
  }
  if (!targets.size) throw new Incomplete("no-targets");
  return targets.values();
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
  degraded: (reason: string) => void,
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
      (reason) => {
        group.failure = reason;
      },
    );
    if (alerts) group.alerts.push(...alerts);
    results.set(key, group);
  }
  return results;
}

async function attempt<T>(read: () => T | Promise<T>, reportFailure: (reason: string) => void) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof BudgetStop) throw error;
    if (error instanceof RequestError || error instanceof Incomplete) {
      reportFailure(error.message);
      return undefined;
    }
    throw error;
  }
}

function alertsFor(
  found: Findings | undefined,
  repo: string,
  source: Source,
  degraded: (reason: string) => void,
) {
  if (!found) return;
  const group = found.get(repo.toLowerCase());
  if (group?.failure) {
    degraded(group.failure);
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

async function readScan({ github, scope, target }: Context, degraded: (reason: string) => void) {
  const scan = await attempt(
    () => privateScan(github, target.repo, target.branch, scope.central),
    degraded,
  );
  if (scan && !scan.complete) degraded("partial-scan");
  return scan;
}

async function snapshot(
  context: Context,
  source: Source,
  feedResults: Findings | undefined,
  degraded: (reason: string) => void,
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
  return plan({ ...identity, issues, alerts: alerts ?? [], scan });
}

async function fetchFeeds(github: GitHub, scope: Scope, report: Report) {
  const feeds = new Map<Feed, Findings | undefined>();
  for (const source of scope.selected) {
    const feed = sources[source].feed;
    if (!feeds.has(feed)) {
      const degraded = (reason: string) => {
        for (const affected of scope.selected.filter((s) => sources[s].feed === feed))
          report("degraded", affected, 0, reason);
      };
      feeds.set(feed, await attempt(() => fetchAlerts(github, scope, feed, degraded), degraded));
    }
  }
  return feeds;
}

async function readIssues(
  github: GitHub,
  repo: string,
  bot: string,
  degraded: (reason: string) => void,
) {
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

function changeFor(
  decision: Decision,
  source: Source,
  target: Repository,
  report: Report,
): Change | undefined {
  if (decision.action === "suppressed") {
    report(decision.action, source, 0, decision.reason);
    return;
  }
  const { repo, index } = target;
  if (canTrack(source, target.private)) report(decision.action, source, index);
  if (decision.action === "unchanged" || decision.action === "conflict") return;
  return { ...decision, repo, source, index };
}

async function collectTarget(
  github: GitHub,
  scope: Scope,
  target: Repository,
  feeds: Map<Feed, Findings | undefined>,
  report: Report,
) {
  const { repo, index } = target;
  const tracked = (source: Source) => canTrack(source, target.private);
  const existing = scope.selected.some(tracked)
    ? await readIssues(github, repo, scope.bot, (reason) =>
        report("degraded", "inventory", index, reason),
      )
    : undefined;
  const changes: Change[] = [];
  let decisions = 0;
  for (const source of scope.selected) {
    const canPublish = tracked(source);
    if (canPublish && !existing) continue;
    const issues = canPublish && existing ? existing.issues : [];
    const decision = await snapshot(
      { github, scope, target, issues },
      source,
      feeds.get(sources[source].feed),
      (reason) => report("degraded", source, index, reason),
    );
    if (!decision || (decision.action === "create" && !existing?.complete)) {
      report("skipped", source, index);
      continue;
    }
    decisions++;
    const change = changeFor(decision, source, target, report);
    if (change) changes.push(change);
  }
  return { decisions, changes };
}

export async function collect(github: GitHub, scope: Scope, report: Report) {
  await github.checkQuota();
  const inventory = await github.pages("/installation/repositories", "repositories");
  const targets = await repositories(inventory, scope, report);
  const feeds = await fetchFeeds(github, scope, report);
  const changes: Change[] = [];
  let decisions = 0;
  for (const target of targets) {
    const result = await collectTarget(github, scope, target, feeds, report);
    decisions += result.decisions;
    changes.push(...result.changes);
  }
  if (!decisions) throw new Incomplete("no-usable-sources");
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
  await github.write("PATCH", issue, { state: "closed", state_reason: "completed" });
  await github.write("POST", `${issue}/comments`, {
    body: `All ${sources[change.source].name} alerts are now resolved or dismissed.`,
  });
}

export async function apply(github: GitHub, changes: Change[], report: Report) {
  await github.checkQuota();
  for (const change of changes) {
    const { source, index } = change;
    await attempt(
      async () => {
        if (source === "secret-scanning") {
          const current = record(await github.get(`/repos/${change.repo}`));
          if (current.full_name !== change.repo) throw new Incomplete("repository-changed");
          if (!canTrack(source, isPrivate(current)))
            return report(publicSecret.action, source, 0, publicSecret.reason);
        }
        await publish(github, change);
        report(change.action, source, index);
      },
      (reason) => report("failed", source, index, reason),
    );
  }
}
