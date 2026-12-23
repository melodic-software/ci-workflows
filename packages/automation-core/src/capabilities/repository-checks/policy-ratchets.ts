/**
 * Render policy-ratchet findings as a `StageReport` and step summary. The
 * engine that finds them is read from `melodic-software/standards` at run time.
 */

import type { StageReport } from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

import type {
  DiffMutationReport,
  RatchetViolationFinding,
} from "./policy-ratchet-types.ts";

function buildPolicyRatchetsReport(params: {
  readonly configPath: string;
  readonly filesCount: number;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly buckets: {
    readonly blockingFindings: readonly RatchetViolationFinding[];
    readonly advisoryFindings: readonly RatchetViolationFinding[];
  };
  readonly mutationReport: DiffMutationReport;
}): StageReport {
  const { buckets, configPath, filesCount, mode, mutationReport } = params;
  const ok = buckets.blockingFindings.length === 0;
  return Object.freeze({
    stageId: `policy-ratchets (${configPath})`,
    status: ok ? ("pass" as const) : ("fail" as const),
    summary: ok
      ? `0 blocking finding(s), ${String(buckets.advisoryFindings.length)} advisory warning(s)`
      : `${String(buckets.blockingFindings.length)} blocking ratchet violation(s)`,
    metrics: Object.freeze({
      filesScanned: filesCount,
      blockingFindings: buckets.blockingFindings.length,
      advisoryFindings: buckets.advisoryFindings.length,
      mode,
      mutationStatus: mutationReport.status,
      survivingDiffMutants: mutationReport.survived,
    }),
    ...(buckets.blockingFindings.length > 0
      ? {
          findings: Object.freeze(
            buckets.blockingFindings.map((f) =>
              Object.freeze({
                severity: "error" as const,
                message: `${f.file}${f.line ? `:${String(f.line)}` : ""}: [${f.rule}] ${f.message}`,
              }),
            ),
          ),
        }
      : {}),
  });
}

/** Build the stage report and step summary for already-classified findings. */
export function summarizePolicyRatchets(
  params: Parameters<typeof buildPolicyRatchetsReport>[0],
): { readonly report: StageReport; readonly summaryMarkdown: string } {
  const report = buildPolicyRatchetsReport(params);
  return Object.freeze({
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
