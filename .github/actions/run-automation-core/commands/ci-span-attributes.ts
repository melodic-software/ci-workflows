import { SHA_PATTERN } from "#automation-core/types";

import { stringField } from "./telemetry-helpers.ts";

const RUN_NUMBER = /^[1-9]\d*$/u;
const SHARED_TOOL_KEY =
  /^run-checks-tools-(Linux|Windows|macOS)-(ARM64|X64|X86|ARM)-v\d+-[0-9a-f]{16}$/u;
const RESTORED = new Set(["exact", "fallback"]);
const WITHOUT_RESTORE = new Set(["disabled", "miss"]);

export function ciSpanAttributes(
  payload: Readonly<Record<string, unknown>>,
  runAttempt: number,
): Record<string, string | number> {
  const attrs: Record<string, string | number> = { "automation.run_attempt": runAttempt };
  const id = stringField(payload.parentRunId);
  const attempt = stringField(payload.parentRunAttempt);
  if (RUN_NUMBER.test(id) && RUN_NUMBER.test(attempt)) {
    attrs["automation.parent_run_id"] = id;
    attrs["automation.parent_run_attempt"] = attempt;
  }
  const origin = stringField(payload.originHeadSha);
  if (SHA_PATTERN.test(origin)) attrs["automation.origin_head_sha"] = origin.toLowerCase();

  const outcome = stringField(payload.cacheRestoreOutcome);
  const matched = stringField(payload.cacheMatchedKey);
  if (RESTORED.has(outcome) || WITHOUT_RESTORE.has(outcome)) {
    attrs["automation.cache_restore_outcome"] = outcome;
  }
  if (RESTORED.has(outcome) && SHARED_TOOL_KEY.test(matched)) {
    attrs["automation.cache_matched_key"] = matched;
  }
  return attrs;
}
