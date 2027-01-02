import { createHash } from "node:crypto";

import { renderIssueBody } from "#automation-core/presentation";
import type { IssueTextNames } from "#automation-core/text-rules";

import { type Alert, type Scan, type Source, scanWorkflow, sources } from "./alerts.ts";
import { identifier } from "./safety.ts";

export const recurring = "recurring";
export interface Issue {
  number: number;
  state: string;
  body: string | null;
  user: { login: string; type: string };
  labels: { name: string }[];
  pull_request?: unknown;
  title?: string;
}
export interface Identity {
  repo: string;
  source: Source;
  bot: string;
}
interface Snapshot extends Identity {
  private: boolean;
  issues: Issue[];
  alerts: Alert[];
  scan?: Scan | undefined;
}
function confirmedPrivate(value: unknown) {
  return typeof value === "boolean" && value;
}

export function canTrack(source: Source, isPrivate: boolean) {
  return source !== "secret-scanning" || confirmedPrivate(isPrivate);
}

export type Decision =
  | { action: "skip" }
  | { action: "conflict" }
  | { action: "noop" }
  | { action: "create"; title: string; body: string }
  | { action: "update"; number: number; body: string }
  | { action: "close"; number: number; body?: string };

const markerPrefix = "<!-- security-triage:v1 ";
const marker = ({ repo, source }: Identity) =>
  `${markerPrefix}repo=${repo.replaceAll("--", "%2D%2D")} source=${source} -->`;
const displayLimit = 100;
const chunkSize = 8;

function matches(identity: Identity, issue: Issue): boolean {
  const body = issue.body ?? "";
  return (
    !issue.pull_request &&
    issue.state === "open" &&
    issue.user?.type === "Bot" &&
    issue.user.login === identity.bot &&
    body.split(/\r?\n/u, 1)[0] === marker(identity) &&
    body.lastIndexOf(markerPrefix) === 0
  );
}

function evidenceLinks({ repo, source }: Identity) {
  const root = `https://github.com/${repo}`;
  return {
    alerts: `${root}/security/${sources[source].feed}`,
    scan: `${root}/actions/workflows/${scanWorkflow}`,
  };
}

export function previousEvidence(identity: Identity, issues: Issue[]) {
  const prior = issues.find((issue) => matches(identity, issue));
  const links = evidenceLinks(identity);
  return {
    tracked: Boolean(prior),
    alerts: prior?.body?.includes(links.alerts),
    scan: prior?.body?.includes(links.scan),
  };
}

function issueBody(
  snapshot: Snapshot,
  issueRules: IssueTextNames,
  text: string,
  acceptanceCriteria = "",
) {
  const body = renderIssueBody(
    {
      summary: `Every open ${sources[snapshot.source].name} finding has a decision.`,
      motivation: "Without a decision, a known weakness can stay open unnoticed.",
      acceptanceCriteria,
      text,
    },
    issueRules,
  );
  return `${marker(snapshot)}\n\n${body}`;
}

function publicBody(snapshot: Snapshot, issueRules: IssueTextNames) {
  const message = snapshot.alerts.length
    ? "Open post-merge security alerts require maintainer triage in the repository"
    : "See the repository";
  return issueBody(
    snapshot,
    issueRules,
    `${message} [Security tab](${evidenceLinks(snapshot).alerts}).`,
  );
}

function privateBody(snapshot: Snapshot, issueRules: IssueTextNames) {
  const { source, alerts, scan } = snapshot;
  const { name } = sources[source];
  const { alerts: url, scan: scanUrl } = evidenceLinks(snapshot);
  const unique = new Map(alerts.map((item) => [item.number, item]));
  const lines = [...unique.values()]
    .sort((a, b) => a.number - b.number)
    .map(({ number, details }) => `- [Alert ${number}](${url}/${number}) ${details}`.trimEnd());
  const text: string[] = [];
  if (lines.length) {
    text.push(
      `[Open ${name} alerts](${url}) (${lines.length})`,
      "",
      ...lines.slice(0, displayLimit),
      "",
    );
    if (lines.length > displayLimit)
      text.push(`See the alert list for ${lines.length - displayLimit} more.`, "");
  }
  if (scan?.count) {
    text.push(`[Private scan summaries](${scanUrl}) · ${scan.count} possible findings`, "");
    if (!scan.complete) text.push("This scan reported errors. Check its coverage.", "");
  }
  if (scan?.count || lines.length > displayLimit) {
    const digest = createHash("sha256")
      .update(JSON.stringify([lines, scan?.fingerprint]))
      .digest("hex");
    const parts: string[] = [];
    for (let i = 0; i < digest.length; i += chunkSize) parts.push(digest.slice(i, i + chunkSize));
    text.push(`<!-- snapshot ${parts.join(" ")} -->`, "");
  }
  return issueBody(
    snapshot,
    issueRules,
    text.join("\n"),
    "- Resolve or dismiss each finding and verify that the next scan is clean.",
  );
}

export function plan(snapshot: Snapshot, issueRules: IssueTextNames): Decision {
  if (!canTrack(snapshot.source, snapshot.private)) return { action: "skip" };
  const matchesFound = snapshot.issues.filter((issue) => matches(snapshot, issue));
  const [issue] = matchesFound;
  if (matchesFound.length > 1 || (issue && !issue.labels.some((label) => label.name === recurring)))
    return { action: "conflict" };
  if (snapshot.scan && !snapshot.scan.complete && !snapshot.scan.count) {
    if (!snapshot.alerts.length || previousEvidence(snapshot, snapshot.issues).scan)
      return { action: "noop" };
  }
  if (!snapshot.alerts.length && !snapshot.scan?.count) {
    if (!issue) return { action: "noop" };
    return {
      action: "close",
      number: identifier(issue.number),
      ...(confirmedPrivate(snapshot.private) ? {} : { body: publicBody(snapshot, issueRules) }),
    };
  }
  return upsert(snapshot, issue, issueRules);
}

function upsert(
  snapshot: Snapshot,
  issue: Issue | undefined,
  issueRules: IssueTextNames,
): Decision {
  const body = confirmedPrivate(snapshot.private)
    ? privateBody(snapshot, issueRules)
    : publicBody(snapshot, issueRules);
  if (!issue)
    return {
      action: "create",
      title: `Review open ${sources[snapshot.source].name} findings`,
      body,
    };
  return issue.body?.replaceAll("\r\n", "\n") === body
    ? { action: "noop" }
    : { action: "update", number: identifier(issue.number), body };
}
