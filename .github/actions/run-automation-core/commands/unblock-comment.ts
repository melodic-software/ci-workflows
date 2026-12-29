import { renderUnblockStickyComment } from "#automation-core";
import { omitUndefined } from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  nonBlankString,
  nonEmptyString,
  pickFields,
  readPayload,
  readTrimmedString,
  writeRequestedOutputFile,
} from "./payload.ts";

function describeUnblockDetails(payload: Readonly<Record<string, unknown>>): string[] {
  const { branch, verificationCommand, escalationReason } = payload;
  const lines = [
    nonEmptyString(branch) && `Branch: \`${branch}\``,
    nonEmptyString(verificationCommand) && `Verification: \`${verificationCommand}\``,
    nonEmptyString(escalationReason) && `Escalation: ${escalationReason}`,
    ...(Array.isArray(payload.bulletItems) ? payload.bulletItems.map(String) : []),
  ];
  return lines.flatMap((line) => line || []);
}

export function handleRenderUnblockComment(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const outcome = String(payload.outcome ?? payload.status ?? "info");
  const status = String(payload.status ?? outcome);
  const rawSha = payload.sha ?? payload.headSha;
  const sha = typeof rawSha === "string" ? rawSha : undefined;
  const bulletItems = describeUnblockDetails(payload);
  const markers = [payload.marker, payload.pushFailureMarker].map(nonBlankString);

  const rendered = renderUnblockStickyComment({
    heading: readTrimmedString(payload.heading) || `PR Unblock (${status})`,
    outcome,
    ...omitUndefined({ sha }),
    ...pickFields(payload, "string", ["summary"]),
    meta: {
      status,
      round: Number(payload.round ?? 0),
      ...(sha ? { sha } : {}),
    },
    ...(bulletItems.length > 0 ? { detailsSummary: "Details", bulletItems } : {}),
  });
  const body = [rendered, ...markers].filter((part) => part !== undefined).join("\n");

  writeRequestedOutputFile(payload, body);
  return {
    outputs: {
      "result-json": JSON.stringify({ length: body.length }),
      "comment-body": body,
    },
    summaryMarkdown: "",
  };
}
