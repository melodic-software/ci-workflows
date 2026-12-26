import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import {
  asWorkItemId,
  type OpenWorkPullRequestRef,
  type WorkItemComment,
  type WorkItemId,
  type WorkItemSnapshot,
} from "#automation-core";

import { asRecord } from "./auto-merge-snapshot.ts";
import { toNonEmptyStrings } from "./payload.ts";

export function readWorkItemId(payload: Readonly<Record<string, unknown>>): WorkItemId {
  return asWorkItemId(String(payload.workItemId ?? payload.issueNumber ?? "item-0"));
}

function readIssueTypeName(payload: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof payload.issueTypeName === "string" && payload.issueTypeName.trim() !== "") {
    return payload.issueTypeName.trim();
  }
  const rawTypeObj = asRecord(payload.type);
  if (typeof rawTypeObj?.name === "string" && rawTypeObj.name.trim() !== "") {
    return rawTypeObj.name.trim();
  }
  return undefined;
}

export function buildWorkItemSnapshot(
  payload: Readonly<Record<string, unknown>>,
): WorkItemSnapshot {
  const num = Number(payload.issueNumber);
  const rawState = String(payload.state ?? payload.workStatus ?? "open").toLowerCase();
  const issueTypeName = readIssueTypeName(payload);
  return {
    id: readWorkItemId(payload),
    provider: String(payload.provider ?? "github"),
    ...(Number.isInteger(num) && num > 0 ? { number: num } : {}),
    title: String(payload.title ?? ""),
    body: String(payload.body ?? ""),
    state: rawState === "closed" ? "closed" : "open",
    ...(issueTypeName === undefined ? {} : { issueTypeName }),
    authorLogin: String(payload.authorLogin ?? ""),
    authorTrusted: typeof payload.authorTrusted === "boolean" && payload.authorTrusted,
    labels: toNonEmptyStrings(payload.labels),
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
    if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink()) continue;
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

export function normalizeWorkComments(raw: unknown): readonly WorkItemComment[] {
  if (!Array.isArray(raw)) return [];
  const comments: WorkItemComment[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    comments.push({
      id: String(rec.id ?? ""),
      authorLogin: String(rec.authorLogin ?? ""),
      authorTrusted: typeof rec.authorTrusted === "boolean" && rec.authorTrusted,
      body: String(rec.body ?? ""),
      createdAt: String(rec.createdAt ?? rec.created_at ?? ""),
      ...(typeof rec.url === "string" ? { url: rec.url } : {}),
    });
  }
  return comments;
}

export function normalizeOpenPrRefs(raw: unknown): readonly OpenWorkPullRequestRef[] {
  if (!Array.isArray(raw)) return [];
  const refs: OpenWorkPullRequestRef[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    refs.push({
      number: Number(rec.number ?? 0),
      title: String(rec.title ?? ""),
      headRefName: String(rec.headRefName ?? rec.headRef ?? ""),
      ...(typeof rec.body === "string" ? { body: rec.body } : {}),
      ...(Array.isArray(rec.linkedWorkItemIds)
        ? { linkedWorkItemIds: toNonEmptyStrings(rec.linkedWorkItemIds) }
        : {}),
      isDraft: Boolean(rec.isDraft),
    });
  }
  return refs;
}
