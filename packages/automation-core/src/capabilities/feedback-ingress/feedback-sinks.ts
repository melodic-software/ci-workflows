import { sanitizeInlineText } from "#shared/presentation/index.ts";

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
import { renderUntrustedFeedbackMarkdown } from "./feedback-markdown.ts";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const DEFAULT_ISSUE_LABELS = Object.freeze(["feedback", "untrusted-input"] as const);
const FORBIDDEN_AUTO_LABELS: ReadonlySet<string> = new Set([
  "agent-ready",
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

export interface GitHubIssueSinkConfig {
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

  constructor(config: GitHubIssueSinkConfig) {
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

  async persist(record: SanitizedFeedbackRecord): Promise<FeedbackSinkResult> {
    const token = (await this.resolveToken()).trim();
    if (!isGitHubAppInstallationToken(token)) {
      throw new Error("GitHubIssueSink resolved token must be a GitHub App installation token");
    }
    const body = renderUntrustedFeedbackMarkdown(record);
    const repoPath = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
    const isComment = record.targetNumber !== null;
    const endpoint = isComment
      ? `${repoPath}/issues/${record.targetNumber}/comments`
      : `${repoPath}/issues`;
    const payload = isComment
      ? { body }
      : {
          title: buildFeedbackIssueTitle(record),
          body,
          labels: [...this.defaultLabels],
        };

    const res = await this.fetchImpl(`${this.apiBaseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "melodic-feedback-ingress",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`GitHubIssueSink POST ${endpoint} failed (HTTP ${res.status})`);
    }
    const parsed: unknown = await res.json().catch(() => null);
    const htmlUrl =
      parsed !== null && typeof parsed === "object" && "html_url" in parsed
        ? (parsed as { readonly html_url?: unknown }).html_url
        : undefined;
    return {
      sink: this.name,
      location:
        typeof htmlUrl === "string" && htmlUrl !== "" ? htmlUrl : `${this.apiBaseUrl}${endpoint}`,
      recordId: record.id,
    };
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
    return {
      sink: this.name,
      location: this.filePath,
      recordId: record.id,
    };
  }
}
