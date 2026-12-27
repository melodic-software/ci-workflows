import { matchesImageMagicBytes } from "./feedback-attachments.ts";
import {
  type AttachmentStore,
  type AttachmentWriteInput,
  CLOUDFLARE_KV_FREE_LIMITS,
  type FeedbackHttpFetch,
  type FeedbackTokenProvider,
  isGitHubAppInstallationToken,
  type KvNamespacePort,
  type LocalFileSystemPort,
  type StoredAttachmentBlob,
  type StoredFeedbackAttachment,
} from "./feedback-contract.ts";
import { decodeSafeAttachmentKey, isAllowedAttachmentMime } from "./feedback-routing.ts";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 20_000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const PREFIX_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  const view = new Uint8Array(digest);
  let hex = "";
  for (const byte of view) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return globalThis.btoa(binary);
}

function dateBucket(isoTimestamp: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(isoTimestamp);
  return match?.[1] ?? "1970-01-01";
}

function normalizeSafePrefix(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/gu, "");
  const value = cleaned || fallback;
  const segments = value.split("/");
  if (
    !PREFIX_RE.test(value) ||
    segments.length > 4 ||
    segments.some((seg) => seg === "." || seg === ".." || seg.length > 128)
  ) {
    throw new Error(`Invalid attachment path prefix "${raw}"`);
  }
  return value;
}

function sanitizeSubmissionSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replaceAll(/[^A-Za-z0-9_-]+/gu, "-")
    .replaceAll(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return (cleaned || "submission").slice(0, 48);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function buildValidatedAttachmentBlob(
  bytes: Uint8Array,
  meta: Readonly<Record<string, unknown>>,
): StoredAttachmentBlob | null {
  if (!isAllowedAttachmentMime(meta.mimeType)) return null;
  if (matchesImageMagicBytes(meta.mimeType, bytes) === null) return null;
  const repository = nonEmptyString(meta.repository);
  const submitter = nonEmptyString(meta.submitter);
  const filename = nonEmptyString(meta.filename);
  const sha256 = nonEmptyString(meta.sha256);
  const targetNumber =
    typeof meta.targetNumber === "number" && Number.isSafeInteger(meta.targetNumber)
      ? meta.targetNumber
      : undefined;
  return {
    bytes,
    mimeType: meta.mimeType,
    ...(repository ? { repository } : {}),
    ...(targetNumber === undefined ? {} : { targetNumber }),
    ...(submitter ? { submitter } : {}),
    ...(filename ? { filename } : {}),
    ...(sha256 ? { sha256 } : {}),
  };
}

export interface CloudflareKvAttachmentStoreConfig {
  readonly kv: KvNamespacePort;
  readonly keyPrefix?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly expirationTtlSeconds?: number | undefined;
}

export class CloudflareKvAttachmentStore implements AttachmentStore {
  readonly name = "cloudflare-kv";
  readonly get?: ((key: string) => Promise<StoredAttachmentBlob | null>) | undefined;
  private readonly kv: KvNamespacePort;
  private readonly keyPrefix: string;
  private readonly maxBytes: number;
  private readonly expirationTtlSeconds: number;

  constructor(config: CloudflareKvAttachmentStoreConfig) {
    this.kv = config.kv;
    this.keyPrefix = normalizeSafePrefix(config.keyPrefix ?? "feedback", "feedback");
    this.maxBytes = Math.min(
      config.maxBytes ?? CLOUDFLARE_KV_FREE_LIMITS.maxValueBytes,
      CLOUDFLARE_KV_FREE_LIMITS.maxValueBytes,
    );
    this.expirationTtlSeconds = Math.max(
      60,
      config.expirationTtlSeconds ?? CLOUDFLARE_KV_FREE_LIMITS.defaultTtlSeconds,
    );
    if (typeof config.kv.getWithMetadata === "function") {
      this.get = (key: string) => this.readAttachment(key);
    }
  }

  async put(input: AttachmentWriteInput): Promise<StoredFeedbackAttachment> {
    if (input.attachment.sizeBytes > this.maxBytes) {
      throw new Error(
        `Attachment size ${input.attachment.sizeBytes} exceeds Cloudflare KV cap ${this.maxBytes}`,
      );
    }
    const hash = await sha256Hex(input.attachment.bytes);
    const safeSub = sanitizeSubmissionSegment(input.submissionId);
    const indexPart = input.index === undefined ? "" : `-${input.index}`;
    const key = `${this.keyPrefix}/${dateBucket(input.submittedAt)}/${safeSub}${indexPart}-${hash.slice(0, 16)}.${input.attachment.extension}`;
    await this.kv.put(key, input.attachment.bytes, {
      expirationTtl: this.expirationTtlSeconds,
      metadata: {
        submissionId: input.submissionId,
        filename: input.attachment.filename,
        mimeType: input.attachment.mimeType,
        sizeBytes: input.attachment.sizeBytes,
        sha256: hash,
        ...(input.repository ? { repository: input.repository } : {}),
        ...(typeof input.targetNumber === "number" ? { targetNumber: input.targetNumber } : {}),
        ...(input.submitter ? { submitter: input.submitter } : {}),
      },
    });
    return {
      id: `${input.submissionId}:${hash.slice(0, 12)}`,
      storage: this.name,
      key,
      filename: input.attachment.filename,
      mimeType: input.attachment.mimeType,
      sizeBytes: input.attachment.sizeBytes,
      sha256: hash,
    };
  }

  private async readAttachment(key: string): Promise<StoredAttachmentBlob | null> {
    const safeKey = decodeSafeAttachmentKey(key);
    if (
      !safeKey?.startsWith(`${this.keyPrefix}/`) ||
      typeof this.kv.getWithMetadata !== "function"
    ) {
      return null;
    }
    const result = await this.kv.getWithMetadata(safeKey, "arrayBuffer");
    if (!result.value) return null;
    const bytes = result.value instanceof Uint8Array ? result.value : new Uint8Array(result.value);
    return buildValidatedAttachmentBlob(bytes, result.metadata ?? {});
  }

  async delete(key: string): Promise<void> {
    if (typeof this.kv.delete === "function") {
      await this.kv.delete(key);
    }
  }
}

export interface GitHubRepoContentsAttachmentStoreConfig {
  readonly repository: string;
  readonly token?: string | undefined;
  readonly tokenProvider?: FeedbackTokenProvider | undefined;
  readonly fetchImpl: FeedbackHttpFetch;
  readonly pathPrefix?: string | undefined;
  readonly branch?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
}

export class GitHubRepoContentsAttachmentStore implements AttachmentStore {
  readonly name = "github-repo-contents";
  private readonly owner: string;
  private readonly repo: string;
  private readonly resolveToken: FeedbackTokenProvider;
  private readonly pathPrefix: string;
  private readonly branch: string | undefined;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: FeedbackHttpFetch;

  constructor(config: GitHubRepoContentsAttachmentStoreConfig) {
    if (config.tokenProvider) {
      this.resolveToken = config.tokenProvider;
    } else if (typeof config.token === "string" && isGitHubAppInstallationToken(config.token)) {
      const staticToken = config.token.trim();
      this.resolveToken = async () => staticToken;
    } else {
      throw new Error(
        "GitHubRepoContentsAttachmentStore requires a GitHub App installation token (ghs_...) or tokenProvider",
      );
    }
    if (!REPO_SLUG_RE.test(config.repository.trim())) {
      throw new Error(`Invalid repository "${config.repository}"`);
    }
    const [owner = "", repo = ""] = config.repository.trim().split("/");
    this.owner = owner;
    this.repo = repo;
    this.pathPrefix = normalizeSafePrefix(
      config.pathPrefix ?? ".feedback-attachments",
      ".feedback-attachments",
    );
    this.branch = config.branch?.trim() || undefined;
    const parsed = new URL(config.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE);
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    if (parsed.protocol !== "https:" && !isLoopback) {
      throw new Error("GitHubRepoContentsAttachmentStore apiBaseUrl must use https:");
    }
    this.apiBaseUrl = parsed.toString().replace(/\/+$/u, "");
    this.fetchImpl = config.fetchImpl;
  }

  async put(input: AttachmentWriteInput): Promise<StoredFeedbackAttachment> {
    const token = (await this.resolveToken()).trim();
    if (!isGitHubAppInstallationToken(token)) {
      throw new Error(
        "GitHubRepoContentsAttachmentStore resolved token must be a GitHub App installation token",
      );
    }
    const hash = await sha256Hex(input.attachment.bytes);
    const safeSub = sanitizeSubmissionSegment(input.submissionId);
    const indexPart = input.index === undefined ? "" : `-${input.index}`;
    const key = `${this.pathPrefix}/${dateBucket(input.submittedAt)}/${safeSub}${indexPart}-${hash.slice(0, 16)}.${input.attachment.extension}`;
    const encodedPath = key.split("/").map(encodeURIComponent).join("/");
    const endpoint = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodedPath}`;
    const payload = {
      message: `chore(feedback): store attachment ${hash.slice(0, 12)} for ${safeSub}`,
      content: encodeBase64(input.attachment.bytes),
      ...(this.branch ? { branch: this.branch } : {}),
    };
    const res = await this.fetchImpl(`${this.apiBaseUrl}${endpoint}`, {
      method: "PUT",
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
      throw new Error(`GitHubRepoContentsAttachmentStore PUT ${key} failed (HTTP ${res.status})`);
    }
    const created = (await res.json()) as {
      readonly content?: { readonly html_url?: string };
    };
    return {
      id: `${input.submissionId}:${hash.slice(0, 12)}`,
      storage: this.name,
      key,
      filename: input.attachment.filename,
      mimeType: input.attachment.mimeType,
      sizeBytes: input.attachment.sizeBytes,
      sha256: hash,
      ...(typeof created.content?.html_url === "string" ? { url: created.content.html_url } : {}),
    };
  }
}

export interface LocalFileAttachmentStoreConfig {
  readonly baseDir: string;
  readonly fs: LocalFileSystemPort;
}

export class LocalFileAttachmentStore implements AttachmentStore {
  readonly name = "local-file";
  readonly get?: ((key: string) => Promise<StoredAttachmentBlob | null>) | undefined;
  readonly delete?: ((key: string) => Promise<void>) | undefined;
  private readonly baseDir: string;
  private readonly fs: LocalFileSystemPort;

  constructor(config: LocalFileAttachmentStoreConfig) {
    const dir = config.baseDir.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
    if (!dir || dir.split("/").includes("..")) {
      throw new Error(`Invalid baseDir "${config.baseDir}" for LocalFileAttachmentStore`);
    }
    this.baseDir = dir;
    this.fs = config.fs;
    if (typeof config.fs.readFile === "function") {
      this.get = (key: string) => this.readAttachment(key);
    }
    if (typeof config.fs.unlink === "function") {
      this.delete = (key: string) => this.removeAttachment(key);
    }
  }

  async put(input: AttachmentWriteInput): Promise<StoredFeedbackAttachment> {
    const hash = await sha256Hex(input.attachment.bytes);
    const bucket = dateBucket(input.submittedAt);
    const safeSub = sanitizeSubmissionSegment(input.submissionId);
    const indexPart = input.index === undefined ? "" : `-${input.index}`;
    const targetDir = `${this.baseDir}/${bucket}`;
    const key = `${bucket}/${safeSub}${indexPart}-${hash.slice(0, 16)}.${input.attachment.extension}`;
    await this.fs.mkdir(targetDir);
    const metaJson = JSON.stringify({
      mimeType: input.attachment.mimeType,
      filename: input.attachment.filename,
      sha256: hash,
      ...(input.repository ? { repository: input.repository } : {}),
      ...(typeof input.targetNumber === "number" ? { targetNumber: input.targetNumber } : {}),
      ...(input.submitter ? { submitter: input.submitter } : {}),
    });
    const metaPath = `${this.baseDir}/${key}.meta.json`;
    await this.fs.writeFile(metaPath, textEncoder.encode(metaJson));
    try {
      await this.fs.writeFile(`${this.baseDir}/${key}`, input.attachment.bytes);
    } catch (error) {
      if (typeof this.fs.unlink === "function") {
        await this.fs.unlink(metaPath).catch(() => {});
      }
      throw error;
    }
    return {
      id: `${input.submissionId}:${hash.slice(0, 12)}`,
      storage: this.name,
      key,
      filename: input.attachment.filename,
      mimeType: input.attachment.mimeType,
      sizeBytes: input.attachment.sizeBytes,
      sha256: hash,
    };
  }

  private async removeAttachment(key: string): Promise<void> {
    const safeKey = decodeSafeAttachmentKey(key);
    if (!safeKey || safeKey.endsWith(".meta.json") || typeof this.fs.unlink !== "function") {
      return;
    }
    await this.fs.unlink(`${this.baseDir}/${safeKey}`).catch(() => {});
    await this.fs.unlink(`${this.baseDir}/${safeKey}.meta.json`).catch(() => {});
  }

  private async readAttachment(key: string): Promise<StoredAttachmentBlob | null> {
    const safeKey = decodeSafeAttachmentKey(key);
    if (!safeKey || safeKey.endsWith(".meta.json") || typeof this.fs.readFile !== "function") {
      return null;
    }
    const bytes = await this.fs.readFile(`${this.baseDir}/${safeKey}`);
    const metaBytes = await this.fs.readFile(`${this.baseDir}/${safeKey}.meta.json`);
    if (!bytes || !metaBytes) return null;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(textDecoder.decode(metaBytes)) as Record<string, unknown>;
    } catch {
      return null;
    }
    return buildValidatedAttachmentBlob(bytes, meta);
  }
}
