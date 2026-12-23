import {
  asWorkItemId,
  BoundaryParseError,
  type WorkItemId,
  type WorkItemRef,
} from "#shared/kernel/index.ts";
import { sha256Hex } from "#shared/runtime/index.ts";

export interface WorkItemComment {
  readonly id: string;
  readonly authorLogin: string;
  readonly authorAssociation?: string;
  readonly authorTrusted?: boolean;
  readonly body: string;
  readonly createdAt: string;
  readonly url?: string;
}

export interface WorkItemSnapshot {
  readonly id: WorkItemId;
  readonly provider: string;
  readonly number?: number;
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly authorLogin: string;
  readonly authorAssociation?: string;
  readonly authorTrusted?: boolean;
  readonly labels: readonly string[];
  readonly url: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFirstString(
  raw: Readonly<Record<string, unknown>>,
  ...keys: readonly string[]
): string | undefined {
  return keys
    .map((key) => raw[key])
    .find((value): value is string => typeof value === "string");
}

function readAuthorLogin(raw: Readonly<Record<string, unknown>>): string {
  const author = [raw.user, raw.author].find(isRecord);
  return typeof author?.login === "string" ? author.login : "unknown";
}

function readLabelNames(rawLabels: unknown): readonly string[] {
  if (!Array.isArray(rawLabels)) {
    return [];
  }
  const names: string[] = [];
  for (const label of rawLabels) {
    const rawName = isRecord(label) ? label.name : label;
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name.length > 0) {
      names.push(name);
    }
  }
  return names;
}

/** Normalize raw work-item body text and compute deterministic SHA-256 digest. */
export function computeWorkItemBodySha256(body: string): string {
  const normalized = body.replaceAll("\r\n", "\n").trim();
  return sha256Hex(normalized);
}

/** Convert an arbitrary tracker issue number or string identifier into opaque `WorkItemId`. */
export function parseWorkItemId(rawId: string | number): WorkItemId {
  const text = typeof rawId === "number" ? String(rawId) : rawId.trim();
  if (text.length === 0) {
    throw new BoundaryParseError("WorkItemId cannot be empty");
  }
  return asWorkItemId(text);
}

/** Build a canonical `WorkItemRef` from a normalized work-item snapshot. */
export function toWorkItemRef(snapshot: WorkItemSnapshot): WorkItemRef {
  return {
    provider: snapshot.provider,
    id: snapshot.id,
    url: snapshot.url,
    title: snapshot.title,
  };
}

/** Parse a raw GitHub REST or GraphQL issue payload into a normalized `WorkItemSnapshot`. */
export function normalizeGitHubIssueSnapshot(
  raw: unknown,
  context: {
    readonly owner?: string;
    readonly repo?: string;
    readonly provider?: string;
  } = {},
): WorkItemSnapshot {
  if (!isRecord(raw)) {
    throw new BoundaryParseError("GitHub issue payload must be an object");
  }
  const rawNumber = raw.number;
  const rawId = raw.id ?? rawNumber;
  if (rawId === undefined || rawId === null) {
    throw new BoundaryParseError("GitHub issue payload requires id or number");
  }
  const number =
    typeof rawNumber === "number" && Number.isInteger(rawNumber)
      ? rawNumber
      : undefined;
  const title = typeof raw.title === "string" ? raw.title : "";
  if (title.trim().length === 0) {
    throw new BoundaryParseError("GitHub issue payload requires title");
  }
  const body = typeof raw.body === "string" ? raw.body : "";
  const stateRaw =
    typeof raw.state === "string" ? raw.state.toLowerCase() : "open";
  const state: "open" | "closed" = stateRaw === "closed" ? "closed" : "open";
  const authorAssociation = readFirstString(
    raw,
    "author_association",
    "authorAssociation",
  );
  const fallbackUrl =
    context.owner !== undefined &&
    context.repo !== undefined &&
    number !== undefined
      ? `https://github.com/${context.owner}/${context.repo}/issues/${number}`
      : `work-item://${String(number ?? rawId)}`;
  const url = readFirstString(raw, "html_url", "url") ?? fallbackUrl;

  return {
    id: parseWorkItemId(number ?? String(rawId)),
    provider: context.provider ?? "github-issues",
    ...(number === undefined ? {} : { number }),
    title: title.trim(),
    body,
    state,
    authorLogin: readAuthorLogin(raw),
    ...(authorAssociation === undefined ? {} : { authorAssociation }),
    labels: readLabelNames(raw.labels),
    url,
    ...(typeof raw.created_at === "string"
      ? { createdAt: raw.created_at }
      : {}),
    ...(typeof raw.createdAt === "string" && raw.created_at === undefined
      ? { createdAt: raw.createdAt }
      : {}),
    ...(typeof raw.updated_at === "string"
      ? { updatedAt: raw.updated_at }
      : {}),
    ...(typeof raw.updatedAt === "string" && raw.updated_at === undefined
      ? { updatedAt: raw.updatedAt }
      : {}),
  };
}

/** Parse a raw GitHub issue comment object into a typed `WorkItemComment`. */
export function normalizeGitHubIssueComment(raw: unknown): WorkItemComment {
  if (!isRecord(raw)) {
    throw new BoundaryParseError("GitHub comment payload must be an object");
  }
  const idValue = raw.id ?? raw.databaseId ?? raw.node_id;
  if (idValue === undefined || idValue === null) {
    throw new BoundaryParseError("GitHub comment requires identifier");
  }
  const authorAssociation = readFirstString(
    raw,
    "author_association",
    "authorAssociation",
  );
  const body = typeof raw.body === "string" ? raw.body : "";
  const createdAt = readFirstString(raw, "created_at", "createdAt") ?? "";
  const url = readFirstString(raw, "html_url", "url");
  return {
    id: String(idValue),
    authorLogin: readAuthorLogin(raw),
    ...(authorAssociation === undefined ? {} : { authorAssociation }),
    body,
    createdAt,
    ...(url === undefined ? {} : { url }),
  };
}
