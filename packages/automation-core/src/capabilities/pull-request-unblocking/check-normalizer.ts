import type { CheckRunIR } from "#shared/kernel/index.ts";
import { sanitizeInlineText } from "#shared/presentation/index.ts";
import { elideCiLog, type LogElisionOptions } from "#shared/runtime/index.ts";

export interface NormalizedFailingCheck {
  readonly name: string;
  readonly kind: CheckRunIR["kind"];
  readonly url?: string;
  readonly source?: CheckRunIR["source"];
  readonly elidedLog: string;
  readonly originalBytes: number;
  readonly elidedBytes: number;
  readonly errorAnchorCount: number;
  readonly truncated: boolean;
}

/**
 * Filter failing PR check runs and deterministically run D4 `elideCiLog` over any
 * available raw logs so prompt builders stay well inside context budgets.
 */
export function normalizeFailingChecks(
  checks: readonly CheckRunIR[],
  rawLogsByCheckName: Readonly<Record<string, string>> = {},
  elisionOptions: LogElisionOptions = {},
): readonly NormalizedFailingCheck[] {
  const failing = checks.filter((check) => check.state === "FAILURE");
  return failing.map((check) => {
    const rawLog = rawLogsByCheckName[check.name] ?? "";
    const elided = elideCiLog(rawLog, elisionOptions);
    return {
      name: sanitizeInlineText(check.name),
      kind: check.kind,
      ...(check.url === undefined ? {} : { url: check.url }),
      ...(check.source === undefined ? {} : { source: check.source }),
      elidedLog: elided.text,
      originalBytes: elided.originalBytes,
      elidedBytes: elided.elidedBytes,
      errorAnchorCount: elided.errorAnchorCount,
      truncated: elided.truncated,
    };
  });
}
