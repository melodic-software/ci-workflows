import {
  type CloudflareAccessAuthConfig,
  type FeedbackAuthResult,
  type HmacInviteAuthConfig,
  verifyCloudflareAccessJwt,
  verifyHmacInviteToken,
} from "./feedback-auth.ts";
import {
  type AttachmentStore,
  FEEDBACK_LIMITS,
  FEEDBACK_SCHEMA_VERSION,
  type FeedbackRateLimiter,
  type FeedbackSink,
  type FeedbackSubmissionRaw,
  type SanitizedFeedbackRecord,
  type StoredFeedbackAttachment,
  type ValidatedFeedbackAttachment,
} from "./feedback-contract.ts";
import { buildCorsHeaders, compileOriginAllowlist, isOriginAllowed } from "./feedback-cors.ts";
import { createMemoryRateLimiter } from "./feedback-rate-limit.ts";
import { sanitizeFeedbackSubmission } from "./feedback-sanitizer.ts";

const JSON_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

export interface FeedbackIngressHandlerConfig {
  readonly repository: string;
  readonly allowedOrigins: readonly string[];
  readonly sink: FeedbackSink;
  readonly attachmentStore?: AttachmentStore | undefined;
  readonly cloudflareAccess?: CloudflareAccessAuthConfig | undefined;
  readonly hmacInvite?: HmacInviteAuthConfig | undefined;
  readonly rateLimiter?: FeedbackRateLimiter | undefined;
  readonly maxAttachmentBytes?: number | undefined;
  readonly maxRequestBodyBytes?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly createId?: (() => string) | undefined;
}

function jsonResponse(
  status: number,
  body: Readonly<Record<string, unknown>>,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function extractInviteToken(request: Request): string {
  const direct = request.headers.get("x-feedback-token")?.trim() ?? "";
  if (direct !== "") return direct;
  const auth = request.headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

async function authenticateRequest(
  request: Request,
  config: FeedbackIngressHandlerConfig,
  nowMs: number,
): Promise<FeedbackAuthResult> {
  const accessToken = request.headers.get("cf-access-jwt-assertion")?.trim() ?? "";
  if (accessToken !== "" && config.cloudflareAccess) {
    return await verifyCloudflareAccessJwt(accessToken, config.cloudflareAccess, nowMs);
  }
  const inviteToken = extractInviteToken(request);
  if (inviteToken !== "" && config.hmacInvite) {
    const hmacConfig: HmacInviteAuthConfig = {
      ...config.hmacInvite,
      expectedRepo: config.hmacInvite.expectedRepo ?? config.repository,
    };
    return await verifyHmacInviteToken(inviteToken, hmacConfig, nowMs);
  }
  return { ok: false, identity: null, error: "Authentication required" };
}

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: boolean; readonly text: string }> {
  if (!request.body) {
    const rawText = await request.text();
    const ok = new TextEncoder().encode(rawText).byteLength <= maxBytes;
    return { ok, text: ok ? rawText : "" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, text: "" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<{
  readonly ok: boolean;
  readonly value: unknown;
  readonly status: number;
  readonly error: string;
}> {
  const contentLenRaw = request.headers.get("content-length");
  if (contentLenRaw !== null) {
    const declared = Number.parseInt(contentLenRaw, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, value: null, status: 413, error: "Request payload too large" };
    }
  }
  const raw = await readBoundedText(request, maxBytes);
  if (!raw.ok) {
    return { ok: false, value: null, status: 413, error: "Request payload too large" };
  }
  try {
    const parsed: unknown = JSON.parse(raw.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, value: null, status: 400, error: "Request body must be a JSON object" };
    }
    return { ok: true, value: parsed, status: 200, error: "" };
  } catch {
    return { ok: false, value: null, status: 400, error: "Malformed JSON request body" };
  }
}

function defaultSubmissionId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `fb-${Date.now()}`;
}

async function persistDraftAttachments(
  config: FeedbackIngressHandlerConfig,
  submissionId: string,
  submittedAt: string,
  attachments: readonly ValidatedFeedbackAttachment[],
): Promise<{
  readonly ok: boolean;
  readonly stored: readonly StoredFeedbackAttachment[];
  readonly error: string;
}> {
  if (attachments.length === 0) return { ok: true, stored: [], error: "" };
  if (!config.attachmentStore) {
    return { ok: false, stored: [], error: "Attachments are not enabled on this ingress" };
  }
  const stored: StoredFeedbackAttachment[] = [];
  for (const attachment of attachments) {
    stored.push(await config.attachmentStore.put({ submissionId, submittedAt, attachment }));
  }
  return { ok: true, stored, error: "" };
}

async function handleFeedbackPost(
  request: Request,
  config: FeedbackIngressHandlerConfig,
  deps: {
    readonly rateLimiter: FeedbackRateLimiter;
    readonly maxBodyBytes: number;
    readonly nowFn: () => number;
    readonly idFn: () => string;
  },
  cors: Readonly<Record<string, string>>,
): Promise<Response> {
  const nowMs = deps.nowFn();
  const auth = await authenticateRequest(request, config, nowMs);
  if (!auth.ok || !auth.identity) {
    return jsonResponse(401, { ok: false, error: auth.error || "Unauthorized" }, cors);
  }
  const rate = await deps.rateLimiter.checkAndConsume(
    `${auth.identity.authMethod}:${auth.identity.subject}`,
    nowMs,
  );
  if (!rate.allowed) {
    return jsonResponse(
      429,
      { ok: false, error: "Rate limit exceeded", retryAfterSeconds: rate.retryAfterSeconds },
      { ...cors, "retry-after": String(rate.retryAfterSeconds) },
    );
  }
  const bodyCheck = await readBoundedJson(request, deps.maxBodyBytes);
  if (!bodyCheck.ok) {
    return jsonResponse(bodyCheck.status, { ok: false, error: bodyCheck.error }, cors);
  }
  const sanitized = sanitizeFeedbackSubmission(bodyCheck.value as FeedbackSubmissionRaw, {
    maxAttachmentBytes: config.maxAttachmentBytes,
  });
  if (!sanitized.ok || !sanitized.draft) {
    return jsonResponse(400, { ok: false, errors: sanitized.errors }, cors);
  }
  const submissionId = deps.idFn();
  const submittedAt = new Date(nowMs).toISOString();
  let storedAttachments: readonly StoredFeedbackAttachment[] = [];
  try {
    const attResult = await persistDraftAttachments(
      config,
      submissionId,
      submittedAt,
      sanitized.draft.attachments,
    );
    if (!attResult.ok) {
      return jsonResponse(400, { ok: false, error: attResult.error }, cors);
    }
    storedAttachments = attResult.stored;
  } catch {
    return jsonResponse(502, { ok: false, error: "Feedback attachment storage failed" }, cors);
  }
  const record: SanitizedFeedbackRecord = {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    id: submissionId,
    submittedAt,
    actor: auth.identity.subject,
    authMethod: auth.identity.authMethod,
    repository: config.repository,
    targetNumber: sanitized.draft.targetNumber,
    category: sanitized.draft.category,
    decision: sanitized.draft.decision,
    message: sanitized.draft.message,
    pagePath: sanitized.draft.pagePath,
    viewport: sanitized.draft.viewport,
    pins: sanitized.draft.pins,
    attachments: storedAttachments,
    redactionCount: sanitized.draft.redactionCount,
  };
  let sinkResult: { readonly sink: string };
  try {
    sinkResult = await config.sink.persist(record);
  } catch {
    return jsonResponse(502, { ok: false, error: "Feedback sink persistence failed" }, cors);
  }
  return jsonResponse(
    201,
    {
      ok: true,
      id: record.id,
      sink: sinkResult.sink,
      attachmentsCount: storedAttachments.length,
      redactionCount: record.redactionCount,
    },
    cors,
  );
}

export function createFeedbackIngressHandler(
  config: FeedbackIngressHandlerConfig,
): (request: Request) => Promise<Response> {
  const allowlist = compileOriginAllowlist(config.allowedOrigins);
  const deps = {
    rateLimiter: config.rateLimiter ?? createMemoryRateLimiter(),
    maxBodyBytes: Math.min(
      config.maxRequestBodyBytes ?? FEEDBACK_LIMITS.maxRequestBodyBytes,
      FEEDBACK_LIMITS.hardMaxAttachmentBytes + 1_048_576,
    ),
    nowFn: config.now ?? (() => Date.now()),
    idFn: config.createId ?? defaultSubmissionId,
  };

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (origin !== null && !isOriginAllowed(origin, allowlist)) {
      return jsonResponse(403, { ok: false, error: "Origin not allowed" });
    }
    const cors = buildCorsHeaders(origin, allowlist);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse(200, { ok: true, service: "feedback-ingress" }, cors);
    }
    if (request.method !== "POST" || url.pathname !== "/feedback") {
      return jsonResponse(404, { ok: false, error: "Not found" }, cors);
    }
    return await handleFeedbackPost(request, config, deps, cors);
  };
}
