/**
 * Pure field projectors that strip bulky unused GitHub REST JSON fields before
 * storing conditional-ETag payloads in memory (reducing retained heap by >90%).
 */

import type { UnattendedMergeDemotion } from "../../shared/types.ts";

const DEMOTION_MARKER_RE =
  /^<!--\s*(?:babysit-merge-demotion|post-merge-failure)\s+sha=([0-9a-f]{40})\s+signal=([a-z-]+)\s*-->/iu;

export function extractUnattendedMergeDemotion(
  node: {
    readonly number?: unknown;
    readonly title?: unknown;
    readonly url?: unknown;
    readonly createdAt?: unknown;
    readonly body?: unknown;
  } | null,
): UnattendedMergeDemotion | null {
  if (!node || typeof node !== "object" || typeof node.number !== "number") {
    return null;
  }
  const body = typeof node.body === "string" ? node.body : "";
  const firstLine = body.trimStart().split(/\r?\n/u, 1)[0]?.trim() ?? "";
  const match = DEMOTION_MARKER_RE.exec(firstLine);
  if (!match?.[1] || !match[2]) return null;
  const title =
    typeof node.title === "string" && node.title.trim() !== ""
      ? node.title.trim()
      : `Demotion record #${node.number}`;
  const url =
    typeof node.url === "string" && /^https?:\/\//iu.test(node.url.trim())
      ? node.url.trim()
      : undefined;
  const createdAt =
    typeof node.createdAt === "string" && node.createdAt.trim() !== ""
      ? node.createdAt.trim()
      : undefined;
  return Object.freeze({
    number: node.number,
    signal: match[2].toLowerCase(),
    sha: match[1].slice(0, 12).toLowerCase(),
    title,
    ...(url ? { url } : {}),
    ...(createdAt ? { createdAt } : {}),
  });
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function slimOrgRepos(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of raw) {
    const rec = asObj(item);
    if (!rec) continue;
    const owner = asObj(rec.owner);
    out.push({
      name: rec.name,
      owner: owner ? { login: owner.login } : null,
      archived: rec.archived,
      disabled: rec.disabled,
      default_branch: rec.default_branch,
    });
  }
  return out;
}

export function slimRepoContents(raw: unknown): Record<string, unknown> {
  const rec = asObj(raw);
  if (!rec) return {};
  return {
    content: rec.content,
    encoding: rec.encoding,
  };
}

export function slimOpenPulls(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) throw new Error("Open PR list unavailable");
  const out: Record<string, unknown>[] = [];
  for (const item of raw) {
    const pr = asObj(item);
    if (!pr) continue;
    const head = asObj(pr.head);
    const base = asObj(pr.base);
    out.push({
      number: pr.number,
      draft: pr.draft,
      mergeable: pr.mergeable,
      mergeable_state: pr.mergeable_state,
      created_at: pr.created_at,
      updated_at: pr.updated_at,
      head: head ? { sha: head.sha, ref: head.ref } : undefined,
      base: base ? { ref: base.ref } : undefined,
    });
  }
  return out;
}

export function slimPullDetail(raw: unknown): Record<string, unknown> {
  const pr = asObj(raw);
  if (!pr) return {};
  return {
    mergeable: pr.mergeable,
    mergeable_state: pr.mergeable_state,
    requested_reviewers: Array.isArray(pr.requested_reviewers)
      ? pr.requested_reviewers.map(() => null)
      : [],
    requested_teams: Array.isArray(pr.requested_teams)
      ? pr.requested_teams.map(() => null)
      : [],
  };
}

export function slimPullReviews(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of raw) {
    const rev = asObj(item);
    if (!rev) continue;
    const user = asObj(rev.user);
    out.push({
      user: user ? { login: user.login } : null,
      state: rev.state,
    });
  }
  return out;
}

export function slimCheckRunsResponse(raw: unknown): {
  total_count?: number;
  check_runs?: Record<string, unknown>[];
} {
  const rec = asObj(raw);
  if (!rec || !Array.isArray(rec.check_runs)) return {};
  const check_runs: Record<string, unknown>[] = [];
  for (const entry of rec.check_runs) {
    const run = asObj(entry);
    if (!run) continue;
    const app = asObj(run.app);
    check_runs.push({
      id: run.id,
      name: run.name,
      status: run.status,
      conclusion: run.conclusion,
      started_at: run.started_at,
      completed_at: run.completed_at,
      ...(app ? { app: { id: app.id, slug: app.slug } } : {}),
    });
  }
  return {
    check_runs,
    ...(typeof rec.total_count === "number"
      ? { total_count: rec.total_count }
      : {}),
  };
}

export function slimClosedPulls(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of raw) {
    const pr = asObj(item);
    if (!pr) continue;
    const head = asObj(pr.head);
    const user = asObj(pr.user);
    const labels = Array.isArray(pr.labels)
      ? pr.labels.map((entry) => {
          if (typeof entry === "string") return entry;
          const labelRec = asObj(entry);
          return labelRec ? { name: labelRec.name } : null;
        })
      : [];
    out.push({
      number: pr.number,
      title: pr.title,
      created_at: pr.created_at,
      merged_at: pr.merged_at,
      manual_intervention: pr.manual_intervention,
      head: head ? { ref: head.ref } : undefined,
      user: user ? { type: user.type, login: user.login } : undefined,
      labels,
    });
  }
  return out;
}

export function slimWorkflowRunsResponse(raw: unknown): {
  workflow_runs?: Record<string, unknown>[];
} {
  const rec = asObj(raw);
  if (!rec || !Array.isArray(rec.workflow_runs)) return { workflow_runs: [] };
  const workflow_runs: Record<string, unknown>[] = [];
  for (const entry of rec.workflow_runs) {
    const run = asObj(entry);
    if (!run) continue;
    const prs = Array.isArray(run.pull_requests)
      ? run.pull_requests.map((p) => {
          const prObj = asObj(p);
          return prObj ? { number: prObj.number } : null;
        })
      : undefined;
    workflow_runs.push({
      id: run.id,
      name: run.name,
      path: run.path,
      status: run.status,
      conclusion: run.conclusion,
      event: run.event,
      head_branch: run.head_branch,
      display_title: run.display_title,
      html_url: run.html_url,
      run_attempt: run.run_attempt,
      created_at: run.created_at,
      run_started_at: run.run_started_at,
      updated_at: run.updated_at,
      ...(prs ? { pull_requests: prs } : {}),
    });
  }
  return { workflow_runs };
}

export function slimArtifactsResponse(raw: unknown): {
  total_count?: number;
  artifacts?: Record<string, unknown>[];
} {
  const rec = asObj(raw);
  if (!rec) return { artifacts: [] };
  const artifacts: Record<string, unknown>[] = [];
  if (Array.isArray(rec.artifacts)) {
    for (const entry of rec.artifacts) {
      const art = asObj(entry);
      if (!art) continue;
      const wfRun = asObj(art.workflow_run);
      artifacts.push({
        id: art.id,
        name: art.name,
        expired: art.expired,
        created_at: art.created_at,
        updated_at: art.updated_at,
        ...(wfRun ? { workflow_run: { id: wfRun.id } } : {}),
      });
    }
  }
  return {
    ...(typeof rec.total_count === "number"
      ? { total_count: rec.total_count }
      : {}),
    artifacts,
  };
}
