import type {
  AttachmentStore,
  FeedbackAuditLogger,
  FeedbackIdentity,
  StoredAttachmentBlob,
} from "./feedback-contract.ts";
import {
  type CompiledAllowedTargets,
  decodeSafeAttachmentKey,
  isAllowedAttachmentMime,
  isIdentityAuthorizedForRepo,
  isTargetAllowedForRepoAndIdentity,
} from "./feedback-routing.ts";

const ATTACHMENT_SECURITY_HEADERS = Object.freeze({
  "content-security-policy": "default-src 'none'; sandbox",
  "x-content-type-options": "nosniff",
  "cache-control": "private, no-store",
});

const JSON_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

export interface AttachmentGetContext {
  readonly rawKeyTail: string;
  readonly identity: FeedbackIdentity;
  readonly allowedRepos: ReadonlyMap<string, string>;
  readonly allowedTargets: CompiledAllowedTargets;
  readonly attachmentStore?: AttachmentStore | undefined;
  readonly onEvent?: FeedbackAuditLogger | undefined;
  readonly cors: Readonly<Record<string, string>>;
}

function jsonErr(status: number, error: string, cors: Readonly<Record<string, string>>): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { ...JSON_HEADERS, ...cors },
  });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function emitSafe(
  onEvent: FeedbackAuditLogger | undefined,
  event: Parameters<FeedbackAuditLogger>[0],
): void {
  if (!onEvent) return;
  try {
    onEvent(event);
  } catch {}
}

function isAuthorizedForAttachment(
  identity: FeedbackIdentity,
  blob: StoredAttachmentBlob,
  allowedRepos: ReadonlyMap<string, string>,
  allowedTargets: CompiledAllowedTargets,
): { readonly ok: boolean; readonly error: string } {
  const blobRepo = blob.repository?.trim().toLowerCase() ?? "";
  if (!blobRepo || !allowedRepos.has(blobRepo)) {
    return { ok: false, error: "Attachment repository is not allowed" };
  }
  if (!isIdentityAuthorizedForRepo(identity, blobRepo, allowedRepos.size)) {
    return { ok: false, error: "Credential is not authorized for this attachment" };
  }
  const canonicalRepo = allowedRepos.get(blobRepo) ?? blobRepo;
  if (
    !isTargetAllowedForRepoAndIdentity(
      identity,
      canonicalRepo,
      blob.targetNumber ?? null,
      allowedTargets,
    )
  ) {
    return { ok: false, error: "Credential is not authorized for this attachment target" };
  }
  if (identity.authMethod === "hmac-invite" && identity.allowedTargetNumber === undefined) {
    const callerKey = `${identity.authMethod}:${identity.subject}`;
    if (!blob.submitter || blob.submitter !== callerKey) {
      return { ok: false, error: "Credential is not authorized for this attachment" };
    }
  }
  return { ok: true, error: "" };
}

export async function serveAuthenticatedAttachment(ctx: AttachmentGetContext): Promise<Response> {
  const safeKey = decodeSafeAttachmentKey(ctx.rawKeyTail);
  if (!safeKey) {
    return jsonErr(400, "Invalid attachment key", ctx.cors);
  }
  if (typeof ctx.attachmentStore?.get !== "function") {
    return jsonErr(404, "Attachment read-back is not enabled", ctx.cors);
  }
  let blob: Awaited<ReturnType<NonNullable<AttachmentStore["get"]>>>;
  try {
    blob = await ctx.attachmentStore.get(safeKey);
  } catch (error) {
    emitSafe(ctx.onEvent, {
      kind: "attachment_error",
      reason: error instanceof Error ? error.message : String(error),
    });
    return jsonErr(502, "Attachment store unavailable", ctx.cors);
  }
  if (!blob) {
    return jsonErr(404, "Attachment not found", ctx.cors);
  }
  if (!isAllowedAttachmentMime(blob.mimeType)) {
    return jsonErr(415, "Unsupported attachment media type", ctx.cors);
  }
  const authz = isAuthorizedForAttachment(ctx.identity, blob, ctx.allowedRepos, ctx.allowedTargets);
  if (!authz.ok) {
    emitSafe(ctx.onEvent, {
      kind: "attachment_access_denied",
      authMethod: ctx.identity.authMethod,
      reason: safeKey,
    });
    return jsonErr(403, authz.error, ctx.cors);
  }
  return new Response(toArrayBuffer(blob.bytes), {
    status: 200,
    headers: {
      ...ctx.cors,
      ...ATTACHMENT_SECURITY_HEADERS,
      "content-type": blob.mimeType,
    },
  });
}
