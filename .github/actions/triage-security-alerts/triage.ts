import { type Alert, type Feed, normalize, type Source, sources } from "./alerts.ts";
import { BudgetStop, type GitHub, Unavailable } from "./github.ts";
import { type Decision, type Issue, plan, previousEvidence, recurring } from "./issues.ts";
import { privateScan } from "./private-scan.ts";
import { Incomplete, identifier, list, record, repositoryName } from "./safety.ts";

export type Change = { repo: string; source: Source; index: number } & Exclude<
  Decision,
  { action: "conflict" | "unchanged" }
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
type Repository = { repo: string; branch: string; private: boolean };
type Findings = Map<string, Alert[]>;

function repositories(rows: unknown[], scope: Scope) {
  const targets = new Map<string, Repository>();
  for (const row of rows) {
    const item = record(row);
    if (item.archived || item.disabled || !item.has_issues) continue;
    const repo = repositoryName(item.full_name, scope.owner);
    if (scope.repo && repo.toLowerCase() !== scope.repo.toLowerCase()) continue;
    if (typeof item.default_branch !== "string" || typeof item.private !== "boolean")
      throw new Incomplete("invalid-inventory");
    targets.set(repo, { repo, branch: item.default_branch, private: item.private });
  }
  if (!targets.size) throw new Incomplete("no-targets");
  return [...targets.values()];
}

async function fetchAlerts(github: GitHub, scope: Scope, feed: Feed, repo = scope.repo) {
  const target = repo ? `repos/${repo}` : `orgs/${scope.owner}`;
  const secretFilter = feed === "secret-scanning" ? "&hide_secret=true" : "";
  const rows = await github.pages(`/${target}/${feed}/alerts?state=open${secretFilter}`);
  const results: Findings = new Map();
  for (const row of rows) {
    const name = repo || repositoryName(record(record(row).repository).full_name, scope.owner);
    const key = name.toLowerCase();
    const group = results.get(key) ?? [];
    group.push(...normalize(feed, row));
    results.set(key, group);
  }
  return results;
}

async function attempt<T>(read: () => Promise<T>, reportFailure: (reason: string) => void) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof BudgetStop) throw error;
    if (error instanceof Unavailable || error instanceof Incomplete) {
      reportFailure(error.message);
      return undefined;
    }
    throw error;
  }
}

function alertsFor(found: Findings | undefined, repo: string, source: Source) {
  return found?.get(repo.toLowerCase())?.filter((alert) => alert.source === source) ?? [];
}

interface Context {
  github: GitHub;
  scope: Scope;
  target: Repository;
  issues: Issue[];
}

async function snapshot(
  { github, scope, target, issues }: Context,
  source: Source,
  feedResults: Findings | undefined,
  degraded: (reason: string) => void,
) {
  const { repo } = target;
  const identity = { source, repo, bot: scope.bot };
  const feed = sources[source].feed;
  const prior = previousEvidence(identity, issues);
  const privateSource = source === "opengrep" && target.private;
  const scan = privateSource
    ? await attempt(() => privateScan(github, repo, target.branch, scope.central), degraded)
    : undefined;
  if (scan && !scan.complete) degraded("partial-scan");

  const select = (found: Findings | undefined) => alertsFor(found, repo, source);
  let alerts = select(feedResults);
  const hadApiAlerts = prior.tracked && (!privateSource || prior.alerts);
  if (hadApiAlerts && !alerts.length && !scope.repo && feedResults) {
    feedResults = await attempt(() => fetchAlerts(github, scope, feed, repo), degraded);
    alerts = select(feedResults);
  }
  if (!feedResults && (!scan || hadApiAlerts)) return;
  if (privateSource && !scan && (!alerts.length || prior.scan)) return;
  return plan({ ...identity, issues, alerts, scan });
}

export async function collect(github: GitHub, scope: Scope, report: Report) {
  await github.checkQuota();
  const inventory = await github.pages("/installation/repositories", "repositories");
  const targets = repositories(inventory, scope);
  const feeds = new Map<Feed, Findings | undefined>();
  for (const source of scope.selected) {
    const feed = sources[source].feed;
    if (!feeds.has(feed)) {
      const rows = await attempt(
        () => fetchAlerts(github, scope, feed),
        (reason) => {
          for (const affected of scope.selected.filter((s) => sources[s].feed === feed))
            report("degraded", affected, 0, reason);
        },
      );
      feeds.set(feed, rows);
    }
  }
  const changes: Change[] = [];
  for (const [offset, target] of targets.entries()) {
    const { repo } = target;
    const index = offset + 1;
    const rows = await attempt(
      () =>
        github.pages(`/repos/${repo}/issues?state=open&creator=${encodeURIComponent(scope.bot)}`),
      (reason) => report("degraded", "inventory", index, reason),
    );
    if (!rows) continue;
    const issues = rows.map((row) => {
      const item = record(row);
      const user = record(item.user);
      if (typeof item.body !== "string" && item.body !== null)
        throw new Incomplete("invalid-issue");
      return {
        number: identifier(item.number),
        state: String(item.state),
        body: item.body,
        labels: list(item.labels).map((label) => ({ name: String(record(label).name) })),
        user: { login: String(user.login), type: String(user.type) },
        pull_request: item.pull_request,
      };
    });
    for (const source of scope.selected) {
      const decision = await snapshot(
        { github, scope, target, issues },
        source,
        feeds.get(sources[source].feed),
        (reason) => report("degraded", source, index, reason),
      );
      report(decision?.action ?? "skipped", source, index);
      if (decision && decision.action !== "unchanged" && decision.action !== "conflict")
        changes.push({ ...decision, repo, source, index });
    }
  }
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
  await github.write("POST", `${issue}/comments`, {
    body: `All ${sources[change.source].name} alerts are now resolved or dismissed.`,
  });
  await github.write("PATCH", issue, { state: "closed", state_reason: "completed" });
}

export async function apply(github: GitHub, changes: Change[], report: Report) {
  await github.checkQuota();
  for (const change of changes) {
    const { source, index } = change;
    await attempt(
      async () => {
        await publish(github, change);
        report(change.action, source, index);
      },
      (reason) => report("degraded", source, index, reason),
    );
  }
}
