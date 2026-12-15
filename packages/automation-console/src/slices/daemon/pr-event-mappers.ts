/**
 * Pure closed-PR and open-PR CI-hold event mappers for `slices/daemon`.
 */

import type { RepoSnapshotInput } from "../../shared/types.ts";
import { parseIsoMs } from "./artifact-timing.ts";

const AUTONOMOUS_BRANCH_PREFIXES: readonly string[] = Object.freeze([
  "automation/",
  "investigation/",
  "dependabot/",
  "release/",
  "version-bump/",
  "sync-standards/",
  "chore/standards-sync",
  "chore/sweep-simplify",
]);

const MANUAL_INTERVENTION_LABELS = new Set([
  "needs-human",
  "needs-owner-decision",
  "manual-merge",
  "human-assisted",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractLabelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  const names: string[] = [];
  for (const entry of labels) {
    if (typeof entry === "string") {
      const trimmed = entry.trim().toLowerCase();
      if (trimmed) names.push(trimmed);
    } else {
      const rec = asRecord(entry);
      if (typeof rec?.name === "string") {
        const trimmed = rec.name.trim().toLowerCase();
        if (trimmed) names.push(trimmed);
      }
    }
  }
  return names;
}

/**
 * Map recently closed/merged PRs into `e2e-lead-time` and `pr-merge` KPI events,
 * distinguishing lane-eligible automation/bot PRs from human-authored PRs.
 */
export function mapClosedPrsToEvents(
  pulls: readonly Record<string, unknown>[],
  repoKey: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const pr of pulls) {
    const mergedMs = parseIsoMs(pr?.merged_at);
    if (mergedMs === null) continue;
    const createdMs = parseIsoMs(pr?.created_at);
    const mergedAt = String(pr.merged_at);
    if (createdMs !== null && mergedMs >= createdMs) {
      out.push(
        Object.freeze({
          kind: "e2e-lead-time",
          repository: repoKey,
          prNumber: pr.number,
          leadTimeMs: mergedMs - createdMs,
          recordedAt: mergedAt,
        }),
      );
    }
    const headRef =
      typeof asRecord(pr.head)?.ref === "string"
        ? String(asRecord(pr.head)?.ref)
        : "";
    const author = asRecord(pr.user);
    const authorType =
      typeof author?.type === "string" ? String(author.type) : "";
    const authorLogin =
      typeof author?.login === "string"
        ? String(author.login).toLowerCase()
        : "";
    const labelNames = extractLabelNames(pr.labels);
    const hasHumanAuthoredLabel = labelNames.includes("human-authored");
    const hasManualIntervention =
      (typeof pr.manual_intervention === "boolean" && pr.manual_intervention) ||
      labelNames.some((name) => MANUAL_INTERVENTION_LABELS.has(name));
    const isAutomationOrBotPr =
      AUTONOMOUS_BRANCH_PREFIXES.some((prefix) => headRef.startsWith(prefix)) ||
      authorType === "Bot" ||
      authorLogin.endsWith("[bot]");
    const laneEligible = isAutomationOrBotPr && !hasHumanAuthoredLabel;
    const humanAuthored = !laneEligible;
    const autonomous = laneEligible && !hasManualIntervention;
    const title = typeof pr.title === "string" ? pr.title : "";
    out.push(
      Object.freeze({
        kind: "pr-merge",
        repository: repoKey,
        prNumber: pr.number,
        autonomous,
        laneEligible,
        humanAuthored,
        ...(hasManualIntervention ? { manualIntervention: true } : {}),
        reverted: /^revert\b/iu.test(title),
        recordedAt: mergedAt,
      }),
    );
  }
  return out;
}

/**
 * Emit `pr-ci-hold` events derived from live open PR snapshots when OTel artifacts do not supply them.
 */
export function buildSnapshotPrCiHoldEvents(
  snapshots: readonly RepoSnapshotInput[],
  observedAt: string,
  coveredKeys?: ReadonlySet<string>,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const snap of snapshots) {
    const repoKey = `${snap.owner}/${snap.repo}`;
    for (const pr of snap.prs) {
      if (
        coveredKeys?.has(`${repoKey}#${pr.number}`) ||
        coveredKeys?.has(`*#${pr.number}`)
      ) {
        continue;
      }
      const failingChecks = pr.checks.filter(
        (c) => c.state === "FAILURE",
      ).length;
      const held = failingChecks > 0;
      out.push(
        Object.freeze({
          kind: "pr-ci-hold",
          repository: repoKey,
          prNumber: pr.number,
          held,
          holdCount: held ? 1 : 0,
          recheckCount: pr.hadPreviousPassingCi && failingChecks > 0 ? 1 : 0,
          recordedAt: observedAt,
        }),
      );
    }
  }
  return out;
}
