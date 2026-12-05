import type {
  KpiRollup,
  PrSnapshotIR,
  PrVerdict,
  StackFrontierVerdict,
} from "@melodic-software/factory-core";

export interface MonitoredRepoConfig {
  readonly owner: string;
  readonly repo: string;
  readonly configPath?: string;
  readonly defaultBranch?: string;
  readonly maxConcurrent?: number;
}

export interface WatchPrTransition {
  readonly prNumber: number;
  readonly previousStatus: PrVerdict["status"] | null;
  readonly nextStatus: PrVerdict["status"];
  readonly ciRegressed: boolean;
  readonly ownerGateIsolated: boolean;
}

export interface WatchPrState {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly observedAt: string;
  readonly frontier: StackFrontierVerdict;
  readonly ciRegressions: readonly number[];
  readonly ownerGatePendingPrs: readonly number[];
  readonly transitions: readonly WatchPrTransition[];
  readonly terminal: boolean;
}

export interface RepoSnapshotInput {
  readonly owner: string;
  readonly repo: string;
  readonly observedAt: string;
  readonly prs: readonly PrSnapshotIR[];
  readonly openReadyIssues?: number;
  readonly activeWipSlots?: number;
  readonly maxConcurrent?: number;
}

export interface RepoFleetStatus {
  readonly repository: string;
  readonly observedAt: string;
  readonly prCount: number;
  readonly readyCount: number;
  readonly waitingCount: number;
  readonly blockedCount: number;
  readonly frontierPr: number | null;
  readonly ciRegressions: readonly number[];
  readonly ownerGatePendingPrs: readonly number[];
  readonly openReadyIssues: number;
  readonly activeWipSlots: number;
  readonly maxConcurrent: number;
  readonly verdicts: readonly PrVerdict[];
}

export interface FleetStatusReport {
  readonly schemaVersion: 1;
  readonly observedAt: string;
  readonly summary: {
    readonly repoCount: number;
    readonly totalPrs: number;
    readonly readyPrs: number;
    readonly waitingPrs: number;
    readonly blockedPrs: number;
    readonly ciRegressions: number;
    readonly ownerGatePendingPrs: number;
  };
  readonly repositories: readonly RepoFleetStatus[];
}

export interface BottleneckFinding {
  readonly id: string;
  readonly category:
    | "lead-time"
    | "skip-repeat"
    | "ci-hold-churn"
    | "merge-queue"
    | "concurrency"
    | "tokens"
    | "revert-rate"
    | "perf-budget"
    | "pr-blocker";
  readonly severity: "high" | "medium" | "low";
  readonly summary: string;
  readonly metricValue: number;
  readonly repository?: string;
}

export interface BottlenecksReport {
  readonly schemaVersion: 1;
  readonly observedAt: string;
  readonly kpiRollup: KpiRollup;
  readonly bottlenecks: readonly BottleneckFinding[];
}

export interface TraceSpanNode {
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly stage: string;
  readonly lane: string;
  readonly status: string;
  readonly durationMs: number | null;
  readonly recordedAt: string;
  readonly entityKind?: string;
  readonly entityId?: string;
}

export interface CorrelatedTraceTimeline {
  readonly traceId: string;
  readonly entityKind: string | null;
  readonly entityId: string | null;
  readonly spanCount: number;
  readonly spans: readonly TraceSpanNode[];
}

export interface TraceQueryReport {
  readonly schemaVersion: 1;
  readonly observedAt: string;
  readonly traces: readonly CorrelatedTraceTimeline[];
}

export interface WorktreeAuditEntry {
  readonly path: string;
  readonly branch: string;
  readonly headSha: string;
  readonly dirty: boolean;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly stale: boolean;
  readonly reasons: readonly string[];
}

export interface WorktreeAuditReport {
  readonly schemaVersion: 1;
  readonly observedAt: string;
  readonly readOnly: true;
  readonly totalWorktrees: number;
  readonly dirtyCount: number;
  readonly staleCount: number;
  readonly lockedCount: number;
  readonly entries: readonly WorktreeAuditEntry[];
}

export interface RateLimitBudgetState {
  readonly requestsSent: number;
  readonly notModifiedHits: number;
  readonly remaining: number | null;
  readonly limit: number | null;
  readonly resetAtIso: string | null;
  readonly peakUtilizationRatio: number;
}

export type DashboardTheme = "auto" | "dark" | "light";

export interface FactoryDashboardOptions {
  readonly title?: string;
  readonly subtitle?: string;
  readonly theme?: DashboardTheme;
  readonly generatedAt?: string;
}

export interface FactoryDashboardSnapshotInput {
  readonly status?: FleetStatusReport;
  readonly bottlenecks?: BottlenecksReport;
  readonly traces?: TraceQueryReport;
  readonly worktrees?: WorktreeAuditReport | null;
  readonly budget?: RateLimitBudgetState | null;
  readonly kpiRollup?: KpiRollup;
  readonly history?: readonly KpiRollup[];
}

export type FactoryDashboardInput =
  | FactoryDashboardSnapshotInput
  | KpiRollup
  | BottlenecksReport
  | FleetStatusReport
  | { readonly kind: "kpi-rollup"; readonly rollup: KpiRollup }
  | null
  | undefined;
