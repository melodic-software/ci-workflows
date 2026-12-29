import {
  asWorkItemId,
  BoundaryParseError,
  isPlainObject,
  omitUndefined,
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
  readonly issueTypeName?: string;
  readonly authorLogin: string;
  readonly authorAssociation?: string;
  readonly authorTrusted?: boolean;
  readonly labels: readonly string[];
  readonly url: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

function readFirstString(
  raw: Readonly<Record<string, unknown>>,
  ...keys: readonly string[]
): string | undefined {
  return keys.map((key) => raw[key]).find((value): value is string => typeof value === "string");
}

function readAuthorLogin(raw: Readonly<Record<string, unknown>>): string {
  const author = [raw.user, raw.author].find(isPlainObject);
  return typeof author?.login === "string" ? author.login : "unknown";
}

function readLabelNames(rawLabels: unknown): readonly string[] {
  if (!Array.isArray(rawLabels)) {
    return [];
  }
  const names: string[] = [];
  for (const label of rawLabels) {
    const rawName = isPlainObject(label) ? label.name : label;
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name.length > 0) {
      names.push(name);
    }
  }
  return names;
}

export function computeWorkItemBodySha256(body: string): string {
  const normalized = body.replaceAll("\r\n", "\n").trim();
  return sha256Hex(normalized);
}

export function parseWorkItemId(rawId: string | number): WorkItemId {
  const text = typeof rawId === "number" ? String(rawId) : rawId.trim();
  if (text.length === 0) {
    throw new BoundaryParseError("WorkItemId cannot be empty");
  }
  return asWorkItemId(text);
}

export function toWorkItemRef(snapshot: WorkItemSnapshot): WorkItemRef {
  return {
    provider: snapshot.provider,
    id: snapshot.id,
    url: snapshot.url,
    title: snapshot.title,
  };
}

interface IssueContext {
  readonly owner?: string;
  readonly repo?: string;
  readonly provider?: string;
}

function readIssueTypeName(raw: Readonly<Record<string, unknown>>): string | undefined {
  const typeName = isPlainObject(raw.type) ? readFirstString(raw.type, "name") : undefined;
  return readFirstString(raw, "issueTypeName")?.trim() || typeName?.trim() || undefined;
}

function buildIssueUrl(id: unknown, number: number | undefined, context: IssueContext): string {
  const { owner, repo } = context;
  return owner !== undefined && repo !== undefined && number !== undefined
    ? `https://github.com/${owner}/${repo}/issues/${number}`
    : `work-item://${String(number ?? id)}`;
}

function readDate(snakeCase: unknown, camelCase: unknown): string | undefined {
  const date = snakeCase === undefined ? camelCase : snakeCase;
  return typeof date === "string" ? date : undefined;
}

export function normalizeGitHubIssueSnapshot(
  raw: unknown,
  context: IssueContext = {},
): WorkItemSnapshot {
  if (!isPlainObject(raw)) {
    throw new BoundaryParseError("GitHub issue payload must be an object");
  }
  const rawId = raw.id ?? raw.number;
  if (rawId === undefined || rawId === null) {
    throw new BoundaryParseError("GitHub issue payload requires id or number");
  }
  const number = Number.isInteger(raw.number) ? (raw.number as number) : undefined;
  const title = readFirstString(raw, "title")?.trim() ?? "";
  if (title === "") {
    throw new BoundaryParseError("GitHub issue payload requires title");
  }
  const url = readFirstString(raw, "html_url", "url") ?? buildIssueUrl(rawId, number, context);
  const isClosed = readFirstString(raw, "state")?.toLowerCase() === "closed";

  return omitUndefined({
    id: parseWorkItemId(number ?? String(rawId)),
    provider: context.provider ?? "github-issues",
    number,
    title,
    body: readFirstString(raw, "body") ?? "",
    state: isClosed ? ("closed" as const) : ("open" as const),
    issueTypeName: readIssueTypeName(raw),
    authorLogin: readAuthorLogin(raw),
    authorAssociation: readFirstString(raw, "author_association", "authorAssociation"),
    labels: readLabelNames(raw.labels),
    url,
    createdAt: readDate(raw.created_at, raw.createdAt),
    updatedAt: readDate(raw.updated_at, raw.updatedAt),
  });
}

export function normalizeGitHubIssueComment(raw: unknown): WorkItemComment {
  if (!isPlainObject(raw)) {
    throw new BoundaryParseError("GitHub comment payload must be an object");
  }
  const idValue = raw.id ?? raw.databaseId ?? raw.node_id;
  if (idValue === undefined || idValue === null) {
    throw new BoundaryParseError("GitHub comment requires identifier");
  }
  const authorAssociation = readFirstString(raw, "author_association", "authorAssociation");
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
