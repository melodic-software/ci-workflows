import { createHash } from "node:crypto";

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
export function canTrack(source: Source, isPrivate: boolean) {
  return source !== "secret-scanning" || (typeof isPrivate === "boolean" && isPrivate);
}

export const publicSecret = { action: "suppressed", reason: "public-secret-suppressed" } as const;
export type Decision =
  | typeof publicSecret
  | { action: "conflict" }
  | { action: "unchanged" }
  | { action: "create"; title: string; body: string }
  | { action: "update"; number: number; body: string }
  | { action: "close"; number: number };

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

function render(snapshot: Snapshot) {
  const { source, alerts, scan } = snapshot;
  const { name } = sources[source];
  const { alerts: url, scan: scanUrl } = evidenceLinks(snapshot);
  const unique = new Map(alerts.map((item) => [item.number, item]));
  const lines = [...unique.values()]
    .sort((a, b) => a.number - b.number)
    .map(({ number, details }) => `- [Alert ${number}](${url}/${number}) ${details}`.trimEnd());
  const body = [marker(snapshot), "", "## Context", ""];
  if (lines.length) {
    body.push(
      `[Open ${name} alerts](${url}) (${lines.length})`,
      "",
      ...lines.slice(0, displayLimit),
      "",
    );
    if (lines.length > displayLimit)
      body.push(`See the alert list for ${lines.length - displayLimit} more.`, "");
  }
  if (scan?.count) {
    body.push(`[Private scan summaries](${scanUrl}) · ${scan.count} possible findings`, "");
    if (!scan.complete) body.push("This scan reported errors. Check its coverage.", "");
  }
  if (scan?.count || lines.length > displayLimit) {
    const digest = createHash("sha256")
      .update(JSON.stringify([lines, scan?.fingerprint]))
      .digest("hex");
    const parts = [];
    for (let i = 0; i < digest.length; i += chunkSize) parts.push(digest.slice(i, i + chunkSize));
    body.push(`<!-- snapshot ${parts.join(" ")} -->`, "");
  }
  body.push(
    "## Acceptance criteria",
    "",
    "- Resolve or dismiss each finding and verify that the next scan is clean.",
  );
  return body.join("\n");
}

export function plan(snapshot: Snapshot): Decision {
  if (!canTrack(snapshot.source, snapshot.private))
    return snapshot.alerts.length ? publicSecret : { action: "unchanged" };
  const matchesFound = snapshot.issues.filter((issue) => matches(snapshot, issue));
  const [issue] = matchesFound;
  if (matchesFound.length > 1 || (issue && !issue.labels.some((label) => label.name === recurring)))
    return { action: "conflict" };
  if (snapshot.scan && !snapshot.scan.complete && !snapshot.scan.count) {
    if (!snapshot.alerts.length || previousEvidence(snapshot, snapshot.issues).scan)
      return { action: "unchanged" };
  }
  if (!snapshot.alerts.length && !snapshot.scan?.count)
    return issue ? { action: "close", number: identifier(issue.number) } : { action: "unchanged" };
  return upsert(snapshot, issue);
}

function upsert(snapshot: Snapshot, issue: Issue | undefined): Decision {
  const body = render(snapshot);
  if (!issue)
    return {
      action: "create",
      title: `Review open ${sources[snapshot.source].name} findings`,
      body,
    };
  return issue.body?.replaceAll("\r\n", "\n") === body
    ? { action: "unchanged" }
    : { action: "update", number: identifier(issue.number), body };
}
