import { sanitizeInlineText } from "#shared/presentation/index.ts";
import type { IssueTextNames } from "#shared/text-rules/index.ts";
import { RUN_IMPLEMENT_LABEL } from "#shared/work-tracking/index.ts";

import {
  FEEDBACK_LIMITS,
  type FeedbackHttpFetch,
  type FeedbackSink,
  type FeedbackSinkResult,
  type FeedbackTokenProvider,
  isGitHubAppInstallationToken,
  type LocalFileSystemPort,
  type SanitizedFeedbackRecord,
} from "./feedback-contract.ts";
import {
  feedbackMarkerStart,
  renderFeedbackIssueBody,
  renderUntrustedFeedbackMarkdown,
} from "./feedback-markdown.ts";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const GITHUB_PAGE_SIZE = 100;
const REPEAT_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const DEFAULT_ISSUE_LABELS = Object.freeze(["feedback", "untrusted-input"] as const);
const FORBIDDEN_AUTO_LABELS: ReadonlySet<string> = new Set([
  "agent-ready",
  RUN_IMPLEMENT_LABEL,
  "automerge",
  "approved",
]);

function assertValidRepository(repository: string): {
  readonly owner: string;
  readonly repo: string;
} {
  const trimmed = repository.trim();
  if (!REPO_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid repository "${repository}" for GitHubIssueSink`);
  }
  const [owner = "", repo = ""] = trimmed.split("/");
  return { owner, repo };
}

function assertSafeApiBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !isLoopback) {
    throw new Error(`GitHubIssueSink apiBaseUrl must use https: (got "${parsed.protocol}")`);
  }
  return parsed.toString().replace(/\/+$/u, "");
}

function filterIssueLabels(labels: readonly string[]): readonly string[] {
  const clean: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim().toLowerCase();
    if (trimmed === "" || FORBIDDEN_AUTO_LABELS.has(trimmed)) continue;
    clean.push(trimmed);
  }
  return clean;
}

function buildFeedbackIssueTitle(record: SanitizedFeedbackRecord): string {
  const firstLine = record.message.split("\n")[0] ?? "";
  const prefix = `[feedback:${record.category}] `;
  const budget = Math.max(12, FEEDBACK_LIMITS.maxTitleChars - prefix.length);
  const summary = sanitizeInlineText(firstLine).slice(0, budget) || "Reviewer feedback";
  return `${prefix}${summary}`;
}

function readText(entry: unknown, field: "body" | "html_url"): string {
  const value = (entry as Readonly<Record<string, unknown>> | null)?.[field];
  return typeof value === "string" ? value : "";
}

function isByBot(entry: unknown): boolean {
  const { user } = entry as { readonly user?: { readonly type?: string } | null };
  return user?.type === "Bot";
}

export interface GitHubIssueSinkConfig {
  readonly readIssueRules: () => Promise<IssueTextNames>;
  readonly repository: string;
  readonly token?: string | undefined;
  readonly tokenProvider?: FeedbackTokenProvider | undefined;
  readonly fetchImpl: FeedbackHttpFetch;
  readonly apiBaseUrl?: string | undefined;
  readonly defaultLabels?: readonly string[] | undefined;
}

export class GitHubIssueSink implements FeedbackSink {
  readonly name = "github-issue";
  private readonly owner: string;
  private readonly repo: string;
  private readonly resolveToken: FeedbackTokenProvider;
  private readonly apiBaseUrl: string;
  private readonly defaultLabels: readonly string[];
  private readonly fetchImpl: FeedbackHttpFetch;
  private readonly readIssueRules: GitHubIssueSinkConfig["readIssueRules"];

  constructor(config: GitHubIssueSinkConfig) {
    this.readIssueRules = config.readIssueRules;
    if (config.tokenProvider) {
      this.resolveToken = config.tokenProvider;
    } else if (typeof config.token === "string" && isGitHubAppInstallationToken(config.token)) {
      const staticToken = config.token.trim();
      this.resolveToken = async () => staticToken;
    } else {
      throw new Error(
        "GitHubIssueSink requires a GitHub App installation token (ghs_...) or tokenProvider to prevent untrusted feedback from posting as a trusted member",
      );
    }
    const { owner, repo } = assertValidRepository(config.repository);
    this.owner = owner;
    this.repo = repo;
    this.apiBaseUrl = assertSafeApiBaseUrl(config.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE);
    this.defaultLabels = filterIssueLabels(config.defaultLabels ?? DEFAULT_ISSUE_LABELS);
    this.fetchImpl = config.fetchImpl;
  }

  private endpointFor(record: SanitizedFeedbackRecord): string {
    const issues = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/issues`;
    return record.targetNumber === null ? issues : `${issues}/${record.targetNumber}/comments`;
  }

  private async request(
    method: "GET" | "POST",
    endpoint: string,
    payload?: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const token = (await this.resolveToken()).trim();
    if (!isGitHubAppInstallationToken(token)) {
      throw new Error("GitHubIssueSink resolved token must be a GitHub App installation token");
    }
    const res = await this.fetchImpl(`${this.apiBaseUrl}${endpoint}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "melodic-feedback-ingress",
        "x-github-api-version": "2022-11-28",
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`GitHubIssueSink ${method} ${endpoint} failed (HTTP ${res.status})`);
    }
    return await res.json().catch(() => null);
  }

  private resultFor(record: SanitizedFeedbackRecord, entry: unknown): FeedbackSinkResult {
    const htmlUrl = readText(entry, "html_url");
    return {
      sink: this.name,
      location: htmlUrl || `${this.apiBaseUrl}${this.endpointFor(record)}`,
      recordId: record.id,
    };
  }

  /** GitHub is the memory: each entry carries its id, also when the answer of GitHub was lost. */
  async find(record: SanitizedFeedbackRecord): Promise<FeedbackSinkResult | null> {
    const start = feedbackMarkerStart(record.id);
    const [label] = this.defaultLabels;
    const since = new Date(Date.parse(record.submittedAt) - REPEAT_WINDOW_MS).toISOString();
    const filter =
      record.targetNumber === null
        ? `&state=all${label ? `&labels=${encodeURIComponent(label)}` : ""}`
        : "";
    for (let page = 1; ; page += 1) {
      const endpoint = `${this.endpointFor(record)}?per_page=${GITHUB_PAGE_SIZE}&page=${page}&since=${since}${filter}`;
      const entries = await this.request("GET", endpoint);
      if (!Array.isArray(entries)) throw new Error(`GitHubIssueSink GET ${endpoint} gave no list`);
      const entry = entries.find(
        (one: unknown) => readText(one, "body").startsWith(start) && isByBot(one),
      );
      if (entry) return this.resultFor(record, entry);
      if (entries.length < GITHUB_PAGE_SIZE) return null;
    }
  }

  async persist(record: SanitizedFeedbackRecord): Promise<FeedbackSinkResult> {
    const payload =
      record.targetNumber === null
        ? {
            title: buildFeedbackIssueTitle(record),
            body: renderFeedbackIssueBody(record, await this.readIssueRules()),
            labels: [...this.defaultLabels],
          }
        : { body: renderUntrustedFeedbackMarkdown(record) };
    return this.resultFor(record, await this.request("POST", this.endpointFor(record), payload));
  }
}

export interface LocalJsonlSinkConfig {
  readonly baseDir: string;
  readonly filename?: string | undefined;
  readonly fs: LocalFileSystemPort;
}

function assertSafeLocalPathSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SAFE_FILE_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid ${label} "${value}" for LocalJsonlSink`);
  }
  return trimmed;
}

export class LocalJsonlSink implements FeedbackSink {
  readonly name = "local-jsonl";
  private readonly baseDir: string;
  private readonly filePath: string;
  private readonly fs: LocalFileSystemPort;

  constructor(config: LocalJsonlSinkConfig) {
    const dir = config.baseDir.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
    if (!dir || dir.split("/").includes("..")) {
      throw new Error(`Invalid baseDir "${config.baseDir}" for LocalJsonlSink`);
    }
    const filename = assertSafeLocalPathSegment(config.filename ?? "feedback.jsonl", "filename");
    this.baseDir = dir;
    this.filePath = `${dir}/${filename}`;
    this.fs = config.fs;
  }

  async persist(record: SanitizedFeedbackRecord): Promise<FeedbackSinkResult> {
    await this.fs.mkdir(this.baseDir);
    const line = `${JSON.stringify(record)}\n`;
    await this.fs.appendFile(this.filePath, line);
    return { sink: this.name, location: this.filePath, recordId: record.id };
  }

  async find(record: SanitizedFeedbackRecord): Promise<FeedbackSinkResult | null> {
    if (!this.fs.readFile) throw new Error("LocalJsonlSink needs readFile to find a record");
    const lines = new TextDecoder().decode((await this.fs.readFile(this.filePath)) ?? undefined);
    const isStored = lines
      .split("\n")
      .some(
        (line) => line !== "" && (JSON.parse(line) as SanitizedFeedbackRecord).id === record.id,
      );
    return isStored ? { sink: this.name, location: this.filePath, recordId: record.id } : null;
  }
}
