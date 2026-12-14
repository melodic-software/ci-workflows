/**
 * Snapshot, comment, and scope normalization helpers for `triage.ts`.
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

import {
  asWorkItemId,
  type OpenWorkPullRequestRef,
  type WorkItemComment,
  type WorkItemSnapshot,
} from "#automation-core";

export function toStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v !== "");
}

export function buildWorkItemSnapshot(
  payload: Readonly<Record<string, unknown>>,
): WorkItemSnapshot {
  const rawId = payload.workItemId ?? payload.issueNumber ?? "item-0";
  const num = Number(payload.issueNumber);
  const rawState = String(
    payload.workStatus ?? payload.state ?? "open",
  ).toLowerCase();
  return {
    id: asWorkItemId(String(rawId)),
    provider: String(payload.provider ?? "github"),
    ...(Number.isInteger(num) && num > 0 ? { number: num } : {}),
    title: String(payload.title ?? ""),
    body: String(payload.body ?? ""),
    state: rawState === "closed" ? "closed" : "open",
    authorLogin: String(payload.authorLogin ?? ""),
    ...(typeof payload.authorAssociation === "string" &&
    payload.authorAssociation !== ""
      ? { authorAssociation: payload.authorAssociation }
      : {}),
    labels: toStringArray(payload.labels),
    url: String(payload.url ?? ""),
  };
}

export function loadWorkspaceScopeFiles(
  workspaceDir: string,
  scopeMemoryPaths: readonly string[],
): Record<string, string> {
  const files: Record<string, string> = {};
  if (!workspaceDir || !existsSync(workspaceDir)) return files;
  const root = realpathSync(path.resolve(workspaceDir));
  const withinRoot = (candidatePath: string) => {
    const rel = path.relative(root, candidatePath);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  for (const rawEntry of scopeMemoryPaths) {
    if (typeof rawEntry !== "string" || rawEntry.trim() === "") continue;
    const candidate = path.resolve(root, rawEntry);
    if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink())
      continue;
    const realCandidate = realpathSync(candidate);
    if (!withinRoot(realCandidate)) continue;
    const stat = statSync(realCandidate);
    if (stat.isFile()) {
      const rel = path.relative(root, realCandidate).split(path.sep).join("/");
      files[rel] = readFileSync(realCandidate, "utf8");
    } else if (stat.isDirectory()) {
      for (const entry of readdirSync(realCandidate)) {
        if (!entry.endsWith(".md")) continue;
        const child = path.join(realCandidate, entry);
        if (lstatSync(child).isSymbolicLink()) continue;
        const realChild = realpathSync(child);
        if (!withinRoot(realChild) || !statSync(realChild).isFile()) continue;
        const rel = path.relative(root, realChild).split(path.sep).join("/");
        files[rel] = readFileSync(realChild, "utf8");
      }
    }
  }
  return files;
}

export function normalizeWorkComments(
  raw: unknown,
): readonly WorkItemComment[] {
  if (!Array.isArray(raw)) return [];
  const comments: WorkItemComment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    comments.push({
      id: String(rec.id ?? ""),
      authorLogin: String(rec.authorLogin ?? ""),
      ...(typeof rec.authorAssociation === "string"
        ? { authorAssociation: rec.authorAssociation }
        : {}),
      body: String(rec.body ?? ""),
      createdAt: String(rec.createdAt ?? rec.created_at ?? ""),
      ...(typeof rec.url === "string" ? { url: rec.url } : {}),
    });
  }
  return comments;
}

export function normalizeOpenPrRefs(
  raw: unknown,
): readonly OpenWorkPullRequestRef[] {
  if (!Array.isArray(raw)) return [];
  const refs: OpenWorkPullRequestRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    refs.push({
      number: Number(rec.number ?? 0),
      title: String(rec.title ?? ""),
      headRefName: String(rec.headRefName ?? rec.headRef ?? ""),
      ...(Array.isArray(rec.linkedWorkItemIds)
        ? { linkedWorkItemIds: toStringArray(rec.linkedWorkItemIds) }
        : {}),
      isDraft: Boolean(rec.isDraft),
    });
  }
  return refs;
}
