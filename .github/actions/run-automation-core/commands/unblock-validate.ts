/**
 * Review-thread validation and D4 log elision subcommand handlers for `unblock.ts`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  type AnnotatedReviewThread,
  elideCiLog,
  evaluateAutoResolvableThreads,
  validateResolvedThreads,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./shared.ts";

export function toStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string");
}

export function normalizeReviewThreads(
  rawThreads: unknown,
): readonly AnnotatedReviewThread[] {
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
      ...(typeof rec.authorLogin === "string"
        ? { authorLogin: rec.authorLogin }
        : {}),
    });
  }
  return threads;
}

function normalizeRequestedThreadEntries(
  rawList: unknown,
): readonly { readonly id: string; readonly reply: string }[] {
  if (!Array.isArray(rawList)) return [];
  const entries: { id: string; reply: string }[] = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.trim() !== "") {
      entries.push({
        id: item.trim(),
        reply: "Resolved by automation unblock",
      });
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const id = String(rec.id ?? "").trim();
      if (id) {
        entries.push({
          id,
          reply: String(rec.reply ?? "Resolved by automation unblock"),
        });
      }
    }
  }
  return entries;
}

function validateThreadOutputAgainstContext(params: {
  readonly outputObj: Readonly<Record<string, unknown>>;
  readonly unresolvedThreads: readonly AnnotatedReviewThread[];
  readonly allowNonOutdatedBotThreads: boolean;
  readonly hasPatch: boolean;
  readonly pushed: boolean;
  readonly checkPatchAndPush: boolean;
}): {
  readonly accepted: readonly { readonly id: string; readonly reply: string }[];
  readonly rejected: readonly string[];
  readonly skippedReason: string;
} {
  if (params.checkPatchAndPush && (!params.hasPatch || !params.pushed)) {
    return { accepted: [], rejected: [], skippedReason: "no-patch-pushed" };
  }
  if (params.outputObj.verification_passed !== true) {
    return {
      accepted: [],
      rejected: [],
      skippedReason: "verification-not-passed",
    };
  }
  const allowlist = evaluateAutoResolvableThreads(params.unresolvedThreads, {
    allowNonOutdatedBotThreads: params.allowNonOutdatedBotThreads,
  });
  const allowedSet = new Set(allowlist.autoResolvableThreadIds);
  const requested = normalizeRequestedThreadEntries(
    params.outputObj.resolved_threads,
  );
  const accepted = requested.filter((entry) => allowedSet.has(entry.id));
  const rejected = requested
    .filter((entry) => !allowedSet.has(entry.id))
    .map((entry) => entry.id);
  return { accepted, rejected, skippedReason: "" };
}

export function handleValidateResolvedThreads(
  ctx: CommandExecutionContext,
): CommandResult {
  const hasPayload = Boolean(ctx.payloadFile || ctx.payload !== undefined);
  const payload = hasPayload ? readPayload(ctx.payloadFile, ctx.payload) : {};
  const outputFile = String(
    payload.outputFile ?? process.env.AUTOMATION_UNBLOCK_OUTPUT_FILE ?? "",
  ).trim();
  const contextFile = String(
    payload.contextFile ?? process.env.AUTOMATION_UNBLOCK_CONTEXT_FILE ?? "",
  ).trim();

  if (outputFile !== "" || contextFile !== "") {
    if (
      outputFile === "" ||
      contextFile === "" ||
      !existsSync(outputFile) ||
      !existsSync(contextFile)
    ) {
      return {
        outputs: {
          "result-json": JSON.stringify({
            accepted: [],
            rejected: [],
            skippedReason: "missing-artifact-file",
          }),
          "validated-threads-json": "[]",
          "rejected-thread-count": "0",
          "skipped-reason": "missing-artifact-file",
        },
        summaryMarkdown: "",
      };
    }
    const outputObj = JSON.parse(readFileSync(outputFile, "utf8")) as Record<
      string,
      unknown
    >;
    const context = JSON.parse(readFileSync(contextFile, "utf8")) as Record<
      string,
      unknown
    >;
    const hasPatch =
      typeof payload.hasPatch === "boolean"
        ? payload.hasPatch
        : process.env.AUTOMATION_UNBLOCK_HAS_PATCH === "true";
    const pushed =
      typeof payload.pushed === "boolean"
        ? payload.pushed
        : process.env.AUTOMATION_UNBLOCK_PUSHED === "true";
    const result = validateThreadOutputAgainstContext({
      outputObj,
      unresolvedThreads: normalizeReviewThreads(context.unresolvedThreads),
      allowNonOutdatedBotThreads: Boolean(payload.allowNonOutdatedBotThreads),
      hasPatch,
      pushed,
      checkPatchAndPush: true,
    });
    return {
      outputs: {
        "result-json": JSON.stringify(result),
        "validated-threads-json": JSON.stringify(result.accepted),
        "rejected-thread-count": String(result.rejected.length),
        "skipped-reason": result.skippedReason,
      },
      summaryMarkdown: "",
    };
  }

  if (
    payload.output &&
    typeof payload.output === "object" &&
    !Array.isArray(payload.output)
  ) {
    const result = validateThreadOutputAgainstContext({
      outputObj: payload.output as Record<string, unknown>,
      unresolvedThreads: normalizeReviewThreads(payload.unresolvedThreads),
      allowNonOutdatedBotThreads: Boolean(payload.allowNonOutdatedBotThreads),
      hasPatch: Boolean(payload.hasPatch),
      pushed: Boolean(payload.pushed),
      checkPatchAndPush: false,
    });
    return {
      outputs: {
        "result-json": JSON.stringify(result),
        "validated-threads-json": JSON.stringify(result.accepted),
        "rejected-thread-count": String(result.rejected.length),
        "skipped-reason": result.skippedReason,
      },
      summaryMarkdown: "",
    };
  }

  const trustedSet = new Set(toStringArray(payload.trustedThreadIds));
  const beforeThreads = normalizeReviewThreads(
    payload.beforeThreads ?? payload.unresolvedThreads,
  );
  const afterThreads = normalizeReviewThreads(payload.afterThreads);
  if (beforeThreads.length > 0 && afterThreads.length > 0) {
    const validation = validateResolvedThreads(
      beforeThreads,
      afterThreads,
      trustedSet,
    );
    return {
      outputs: {
        "result-json": JSON.stringify(validation),
        "validated-threads-json": JSON.stringify(
          beforeThreads
            .filter((t) => !t.resolved && trustedSet.has(t.id))
            .map((t) => ({ id: t.id, reply: "Resolved" })),
        ),
        "rejected-thread-count": String(
          validation.improperlyResolvedIds.length,
        ),
        "skipped-reason": "",
      },
      summaryMarkdown: "",
    };
  }

  const requested = normalizeRequestedThreadEntries(payload.requested);
  const accepted = requested.filter((entry) => trustedSet.has(entry.id));
  const rejected = requested
    .filter((entry) => !trustedSet.has(entry.id))
    .map((entry) => entry.id);
  return {
    outputs: {
      "result-json": JSON.stringify({ accepted, rejected }),
      "validated-threads-json": JSON.stringify(accepted),
      "rejected-thread-count": String(rejected.length),
      "skipped-reason": "",
    },
    summaryMarkdown: "",
  };
}

export function handleElideCiLog(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawLog =
    typeof payload.logFile === "string" &&
    payload.logFile !== "" &&
    existsSync(payload.logFile)
      ? readFileSync(payload.logFile, "utf8")
      : String(payload.logText ?? "");
  const rawMaxBytes = payload.maxBytes ?? payload.maxChars;
  const elided = elideCiLog(
    rawLog,
    typeof rawMaxBytes === "number" && Number.isFinite(rawMaxBytes)
      ? { maxBytes: rawMaxBytes }
      : undefined,
  );
  const text = elided.text;
  if (
    typeof payload.outputFile === "string" &&
    payload.outputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.outputFile), { recursive: true });
    writeFileSync(payload.outputFile, text, "utf8");
  }
  return {
    outputs: {
      "result-json": JSON.stringify(elided),
    },
    summaryMarkdown: "",
  };
}
