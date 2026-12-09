/**
 * Shared leaf types and deterministic formatting helpers for the dashboard slice.
 * Zero sibling imports so the dashboard module graph stays strictly acyclic.
 */

import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  CollectorMetadata,
  FleetStatusReport,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";

export type MetricTone = "ok" | "warn" | "danger" | "neutral";

export interface NormalizedDashboardSnapshot {
  readonly observedAt: string;
  readonly status: FleetStatusReport;
  readonly bottlenecks: BottlenecksReport;
  readonly traces: TraceQueryReport;
  readonly worktrees: WorktreeAuditReport | null;
  readonly budget: RateLimitBudgetState | null;
  readonly history: readonly KpiRollup[];
  readonly repoConventions: readonly RepoConventionSummary[];
  readonly collector: CollectorMetadata | null;
  readonly mainRedDurationMs: number | null;
  readonly mainRedByRepo: readonly RepoMainRedBreakdown[];
}

export interface KpiCardViewModel {
  readonly id: string;
  readonly label: string;
  readonly primaryValue: string;
  readonly detail: string;
  readonly tone: MetricTone;
  readonly ratio: number | null;
  readonly sparkline: readonly number[];
  readonly stackedSegments?: readonly {
    readonly label: string;
    readonly value: number;
    readonly tone: MetricTone;
  }[];
}

export interface ValidationCheckItem {
  readonly id: string;
  readonly label: string;
  readonly status: "pass" | "warn" | "fail" | "info";
  readonly tone: MetricTone;
  readonly value: string;
  readonly detail: string;
}

export function toFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function toNullableFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes.toFixed(1)}m`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  const days = hours / 24;
  return `${days.toFixed(1)}d`;
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "0.0%";
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatCompactCount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}
