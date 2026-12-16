/**
 * Local standalone contracts for `web-ui` SSE events, run-artifact inspection, and HIL routes.
 * Deliberately independent of external workspace packages so `web-ui` tests run standalone.
 */

export type LifecycleEventType =
  | "stage.queued"
  | "stage.started"
  | "stage.progressed"
  | "stage.completed"
  | "stage.failed"
  | "human.action_required"
  | "signal.applied"
  | "signal.removed";

export type LifecycleEventStatus =
  | "queued"
  | "preparing"
  | "running"
  | "validating"
  | "completed"
  | "failed"
  | "handed-off"
  | "cancelled"
  | "waiting-human";

export interface DeepLinkRef {
  readonly label: string;
  readonly url: string;
}

export interface WorkItemRef {
  readonly provider: string;
  readonly id: string;
  readonly url: string;
  readonly title?: string | undefined;
}

export interface ChangeRef {
  readonly provider: string;
  readonly id: string;
  readonly url: string;
  readonly headSha: string;
}

export interface RunRef {
  readonly id: string;
  readonly url: string;
  readonly runner: string;
  readonly attempt: number;
}

export interface HumanActionRequired {
  readonly tier: 2 | 3;
  readonly kind: string;
  readonly summary: string;
  readonly options?: readonly string[] | undefined;
  readonly deepLinks: readonly DeepLinkRef[];
}

export interface LifecycleEvent {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly eventType: LifecycleEventType | string;
  readonly timestamp: string;
  readonly traceparent: string;
  readonly repository: string;
  readonly stage: string;
  readonly status: LifecycleEventStatus | string;
  readonly workItemRef: WorkItemRef;
  readonly changeRef?: ChangeRef | undefined;
  readonly runRef: RunRef;
  readonly humanActionRequired?: HumanActionRequired | undefined;
  readonly deepLinks: readonly DeepLinkRef[];
  readonly dispatchMetadata: Readonly<Record<string, unknown>>;
}

export interface SseEventEnvelope {
  readonly id: string;
  readonly eventName: string;
  readonly data: Record<string, unknown>;
}

export interface SseEventPublisher {
  publishEvent: (
    event: Record<string, unknown> | LifecycleEvent,
    options?: { readonly eventName?: string; readonly id?: string },
  ) => SseEventEnvelope | null;
}

export interface RunSummary {
  readonly runId: string;
  readonly repository: string | null;
  readonly stage: string | null;
  readonly status: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly recordedAt: string | null;
  readonly durationMs: number | null;
  readonly costUsd: number | null;
  readonly hasResult: boolean;
  readonly hasTranscript: boolean;
  readonly eventCount: number;
  readonly workItemRef?: WorkItemRef | null | undefined;
  readonly changeRef?: ChangeRef | null | undefined;
  readonly runUrl?: string | null | undefined;
  readonly deepLinks?: readonly DeepLinkRef[] | undefined;
}
