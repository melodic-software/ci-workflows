import { existsSync, readFileSync } from "node:fs";
import process from "node:process";

import {
  type AnnotatedReviewThread,
  evaluateAutoResolvableThreads,
  isUnblockVerificationRejected,
  normalizeEmDashes,
  sanitizeMultilineText,
  TRUSTED_AUTOMATION_BOT_LOGINS,
  validateResolvedThreads,
} from "#automation-core";

import { isExplicitTrue } from "./auto-merge-snapshot.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload, toStrings } from "./payload.ts";

export { toStrings as toStringArray };

const DEFAULT_THREAD_REPLY = "Resolved by automation unblock";
const MAX_THREAD_REPLY_CHARS = 2000;
const TRUSTED_UNBLOCK_MARKER_BOTS = new Set(
  TRUSTED_AUTOMATION_BOT_LOGINS.map((login) => login.toLowerCase()),
);

type UnblockComment = {
  readonly body?: unknown;
  readonly authorLogin?: unknown;
  readonly authorIsBot?: unknown;
  readonly authorType?: unknown;
  readonly user?: { readonly login?: unknown; readonly type?: unknown };
};

function isTrustedUnblockAuthor(record: UnblockComment): boolean {
  if (typeof record.authorIsBot === "boolean" && !record.authorIsBot) {
    return false;
  }
  if (record.authorType !== undefined && String(record.authorType) !== "Bot") {
    return false;
  }
  if (
    record.user &&
    typeof record.user === "object" &&
    record.user.type !== undefined &&
    String(record.user.type) !== "Bot"
  ) {
    return false;
  }
  const login = String(record.authorLogin ?? record.user?.login ?? "")
    .trim()
    .toLowerCase();
  return TRUSTED_UNBLOCK_MARKER_BOTS.has(login);
}

export function extractTrustedUnblockCommentBodies(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const bodies: string[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as UnblockComment;
    if (!isTrustedUnblockAuthor(record)) continue;
    bodies.push(String(record.body ?? ""));
  }
  return bodies;
}

export function normalizeReviewThreads(rawThreads: unknown): readonly AnnotatedReviewThread[] {
  if (!Array.isArray(rawThreads)) return [];
  const threads: AnnotatedReviewThread[] = [];
  for (const item of rawThreads) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    threads.push({
      id: String(rec.id ?? ""),
      resolved: Boolean(rec.resolved ?? rec.isResolved),
      outdated: Boolean(rec.outdated ?? rec.isOutdated),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.authorLogin === "string" ? { authorLogin: rec.authorLogin } : {}),
      autoResolvable: isExplicitTrue(rec.autoResolvable),
    });
  }
  return threads;
}

interface ThreadReply {
  readonly id: string;
  readonly reply: string;
}

function normalizeRequestedThreadEntries(rawList: unknown): readonly ThreadReply[] {
  if (!Array.isArray(rawList)) return [];
  const entries: ThreadReply[] = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.trim() !== "") {
      entries.push({
        id: item.trim(),
        reply: DEFAULT_THREAD_REPLY,
      });
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const id = String(rec.id ?? "").trim();
      if (id) {
        entries.push({
          id,
          reply:
            normalizeEmDashes(
              sanitizeMultilineText(String(rec.reply ?? ""), MAX_THREAD_REPLY_CHARS).trim(),
            ) || DEFAULT_THREAD_REPLY,
        });
      }
    }
  }
  return entries;
}

interface ThreadValidation {
  readonly accepted: readonly ThreadReply[];
  readonly rejected: readonly string[];
  readonly skippedReason: string;
}

function skippedValidation(skippedReason: string): ThreadValidation {
  return { accepted: [], rejected: [], skippedReason };
}

function threadResult(
  result: object,
  threads: readonly ThreadReply[],
  rejectedCount: number,
  skippedReason = "",
  hasPatch = false,
): CommandResult {
  return {
    outputs: {
      "result-json": JSON.stringify(result),
      "validated-threads-json": JSON.stringify(threads),
      "has-thread-only-work": String(threads.length > 0 && !hasPatch),
      "rejected-thread-count": String(rejectedCount),
      "skipped-reason": skippedReason,
    },
    summaryMarkdown: "",
  };
}

function validationResult(validation: ThreadValidation, hasPatch = false): CommandResult {
  return threadResult(
    validation,
    validation.accepted,
    validation.rejected.length,
    validation.skippedReason,
    hasPatch,
  );
}

function validateThreadOutputAgainstContext(params: {
  readonly outputObj: Readonly<Record<string, unknown>>;
  readonly unresolvedThreads: readonly AnnotatedReviewThread[];
  readonly hasPatch: boolean;
}): ThreadValidation {
  if (params.outputObj.status === "needs-human" || params.outputObj.status === "needs-session") {
    return skippedValidation(params.outputObj.status);
  }
  const changedFiles = params.outputObj.changed_files;
  if (!params.hasPatch && Array.isArray(changedFiles) && changedFiles.length > 0) {
    return skippedValidation("changes-without-patch");
  }
  if (
    isUnblockVerificationRejected({
      verificationPassed: params.outputObj.verification_passed,
      hasPatch: params.hasPatch,
    })
  ) {
    return skippedValidation("verification-not-passed");
  }
  const allowlist = evaluateAutoResolvableThreads(params.unresolvedThreads);
  const allowedSet = new Set(allowlist.autoResolvableThreadIds);
  const requested = normalizeRequestedThreadEntries(params.outputObj.resolved_threads);
  const accepted = requested.filter(
    (entry, index) =>
      allowedSet.has(entry.id) && requested.findIndex(({ id }) => id === entry.id) === index,
  );
  const rejected = requested.filter((entry) => !allowedSet.has(entry.id)).map((entry) => entry.id);
  return { accepted, rejected, skippedReason: "" };
}

export function handleValidateResolvedThreads(ctx: CommandExecutionContext): CommandResult {
  const hasPayload = Boolean(ctx.payloadFile || ctx.payload !== undefined);
  const payload = hasPayload ? readPayload(ctx.payloadFile, ctx.payload) : {};
  const outputFile = String(
    payload.outputFile ?? process.env.AUTOMATION_UNBLOCK_OUTPUT_FILE ?? "",
  ).trim();
  const contextFile = String(
    payload.contextFile ?? process.env.AUTOMATION_UNBLOCK_CONTEXT_FILE ?? "",
  ).trim();

  if (outputFile !== "" || contextFile !== "") {
    if (![outputFile, contextFile].every((file) => file !== "" && existsSync(file))) {
      return validationResult(skippedValidation("missing-artifact-file"));
    }
    const outputObj = JSON.parse(readFileSync(outputFile, "utf8")) as Record<string, unknown>;
    const context = JSON.parse(readFileSync(contextFile, "utf8")) as Record<string, unknown>;
    const hasPatch =
      typeof payload.hasPatch === "boolean"
        ? payload.hasPatch
        : process.env.AUTOMATION_UNBLOCK_HAS_PATCH === "true";
    return validationResult(
      validateThreadOutputAgainstContext({
        outputObj,
        unresolvedThreads: normalizeReviewThreads(context.unresolvedThreads),
        hasPatch,
      }),
      hasPatch,
    );
  }

  if (payload.output && typeof payload.output === "object" && !Array.isArray(payload.output)) {
    const hasPatch = Boolean(payload.hasPatch);
    return validationResult(
      validateThreadOutputAgainstContext({
        outputObj: payload.output as Record<string, unknown>,
        unresolvedThreads: normalizeReviewThreads(payload.unresolvedThreads),
        hasPatch,
      }),
      hasPatch,
    );
  }

  const trustedSet = new Set(toStrings(payload.trustedThreadIds));
  const beforeThreads = normalizeReviewThreads(payload.beforeThreads ?? payload.unresolvedThreads);
  const afterThreads = normalizeReviewThreads(payload.afterThreads);
  if (beforeThreads.length > 0 && afterThreads.length > 0) {
    const validation = validateResolvedThreads(beforeThreads, afterThreads, trustedSet);
    return threadResult(
      validation,
      beforeThreads
        .filter((t) => !t.resolved && trustedSet.has(t.id))
        .map((t) => ({ id: t.id, reply: "Resolved" })),
      validation.improperlyResolvedIds.length,
    );
  }

  const requested = normalizeRequestedThreadEntries(payload.requested);
  const accepted = requested.filter((entry) => trustedSet.has(entry.id));
  const rejected = requested.filter((entry) => !trustedSet.has(entry.id)).map((entry) => entry.id);
  return threadResult({ accepted, rejected }, accepted, rejected.length);
}
