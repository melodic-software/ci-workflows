import type {
  AttachmentStore,
  FeedbackAuditLogger,
  FeedbackRateLimitDecision,
  FeedbackRateLimiter,
  FeedbackSink,
  SanitizedFeedbackRecord,
  StoredFeedbackAttachment,
  ValidatedFeedbackAttachment,
} from "./feedback-contract.ts";
import { stampAttachmentUrls } from "./feedback-routing.ts";

const JSON_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

export type FeedbackSinkResolver = (repository: string) => FeedbackSink;

export interface PersistSubmissionContext {
  readonly attachmentStore?: AttachmentStore | undefined;
  readonly resolveSink: FeedbackSinkResolver;
  readonly onEvent?: FeedbackAuditLogger | undefined;
  readonly record: SanitizedFeedbackRecord;
  /** The sender chose the id, so the sink may already hold this record. */
  readonly mayBeRepeated: boolean;
  readonly attachments: readonly ValidatedFeedbackAttachment[];
  readonly attachmentBaseUrl: string | null;
  readonly cors: Readonly<Record<string, string>>;
}

export function jsonResponse(
  status: number,
  body: Readonly<Record<string, unknown>>,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

export function emitAuditSafe(
  onEvent: FeedbackAuditLogger | undefined,
  event: Parameters<FeedbackAuditLogger>[0],
): void {
  if (!onEvent) return;
  try {
    onEvent(event);
  } catch {}
}

export async function checkRateLimitSafe(
  rateLimiter: FeedbackRateLimiter,
  identityKey: string,
  nowMs: number,
  onEvent: FeedbackAuditLogger | undefined,
  cors: Readonly<Record<string, string>>,
): Promise<Response | null> {
  let rate: FeedbackRateLimitDecision;
  try {
    rate = await rateLimiter.checkAndConsume(identityKey, nowMs);
  } catch (error) {
    emitAuditSafe(onEvent, {
      kind: "rate_limit_error",
      reason: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse(
      503,
      { ok: false, error: "Rate limiter unavailable" },
      { ...cors, "retry-after": "60" },
    );
  }
  if (!rate.allowed) {
    emitAuditSafe(onEvent, { kind: "rate_limited", reason: identityKey });
    return jsonResponse(
      429,
      { ok: false, error: "Rate limit exceeded", retryAfterSeconds: rate.retryAfterSeconds },
      { ...cors, "retry-after": String(rate.retryAfterSeconds) },
    );
  }
  return null;
}

async function rollbackAttachments(
  store: AttachmentStore | undefined,
  stored: readonly StoredFeedbackAttachment[],
  submissionId: string,
  onEvent: FeedbackAuditLogger | undefined,
): Promise<void> {
  if (!store || stored.length === 0) return;
  if (typeof store.delete !== "function") {
    emitAuditSafe(onEvent, {
      kind: "attachment_orphaned",
      submissionId,
      reason: stored.map((item) => item.key).join(","),
    });
    return;
  }
  const failedKeys: string[] = [];
  for (const item of stored) {
    try {
      await store.delete(item.key);
    } catch {
      failedKeys.push(item.key);
    }
  }
  if (failedKeys.length > 0) {
    emitAuditSafe(onEvent, {
      kind: "attachment_orphaned",
      submissionId,
      reason: failedKeys.join(","),
    });
  }
}

async function persistDraftAttachments(
  store: AttachmentStore | undefined,
  record: SanitizedFeedbackRecord,
  attachments: readonly ValidatedFeedbackAttachment[],
  onEvent: FeedbackAuditLogger | undefined,
): Promise<{
  readonly ok: boolean;
  readonly stored: readonly StoredFeedbackAttachment[];
  readonly error: string;
}> {
  if (attachments.length === 0) return { ok: true, stored: [], error: "" };
  if (!store) {
    return { ok: false, stored: [], error: "Attachments are not enabled on this ingress" };
  }
  const stored: StoredFeedbackAttachment[] = [];
  try {
    for (let index = 0; index < attachments.length; index += 1) {
      const attachment = attachments[index];
      if (!attachment) continue;
      stored.push(
        await store.put({
          submissionId: record.id,
          submittedAt: record.submittedAt,
          attachment,
          index,
          repository: record.repository,
          targetNumber: record.targetNumber,
          submitter: `${record.authMethod}:${record.actor}`,
        }),
      );
    }
    return { ok: true, stored, error: "" };
  } catch (error) {
    await rollbackAttachments(store, stored, record.id, onEvent);
    throw error;
  }
}

function sinkFailure(ctx: PersistSubmissionContext, error: unknown): Response {
  emitAuditSafe(ctx.onEvent, {
    kind: "sink_error",
    submissionId: ctx.record.id,
    reason: error instanceof Error ? error.message : String(error),
  });
  return jsonResponse(502, { ok: false, error: "Feedback sink persistence failed" }, ctx.cors);
}

function submittedAnswer(ctx: PersistSubmissionContext, sink: string): Response {
  return jsonResponse(
    201,
    {
      ok: true,
      id: ctx.record.id,
      repository: ctx.record.repository,
      sink,
      attachmentsCount: ctx.attachments.length,
      redactionCount: ctx.record.redactionCount,
    },
    ctx.cors,
  );
}

export async function persistSubmissionWithRollback(
  ctx: PersistSubmissionContext,
): Promise<Response> {
  if (ctx.mayBeRepeated) {
    try {
      const first = await ctx.resolveSink(ctx.record.repository).find(ctx.record);
      if (first) return submittedAnswer(ctx, first.sink);
    } catch (error) {
      return sinkFailure(ctx, error);
    }
  }
  let storedAttachments: readonly StoredFeedbackAttachment[] = [];
  try {
    const attResult = await persistDraftAttachments(
      ctx.attachmentStore,
      ctx.record,
      ctx.attachments,
      ctx.onEvent,
    );
    if (!attResult.ok) {
      return jsonResponse(400, { ok: false, error: attResult.error }, ctx.cors);
    }
    storedAttachments = stampAttachmentUrls(attResult.stored, ctx.attachmentBaseUrl);
  } catch (error) {
    emitAuditSafe(ctx.onEvent, {
      kind: "attachment_error",
      submissionId: ctx.record.id,
      reason: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse(502, { ok: false, error: "Feedback attachment storage failed" }, ctx.cors);
  }

  const finalRecord: SanitizedFeedbackRecord = { ...ctx.record, attachments: storedAttachments };
  let sinkName: string;
  try {
    const sinkResult = await ctx.resolveSink(finalRecord.repository).persist(finalRecord);
    sinkName = sinkResult.sink;
  } catch (error) {
    // Invariant: an entry keeps its pictures, also when it was stored and only the answer was lost.
    if (!ctx.mayBeRepeated) {
      await rollbackAttachments(
        ctx.attachmentStore,
        storedAttachments,
        finalRecord.id,
        ctx.onEvent,
      );
    }
    return sinkFailure(ctx, error);
  }
  emitAuditSafe(ctx.onEvent, {
    kind: "submitted",
    submissionId: finalRecord.id,
    authMethod: finalRecord.authMethod,
  });
  return submittedAnswer(ctx, sinkName);
}
