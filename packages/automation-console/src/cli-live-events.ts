/**
 * CLI helpers bridging daemon lifecycle state changes and local artifact/HIL paths
 * to the loopback Web UI server (`StartDashboardServerOptions`).
 */

import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { FleetStatusReport } from "./shared/types.ts";
import type {
  DashboardServerHandle,
  HilRouteOptions,
} from "./slices/web-ui/index.ts";

export interface LiveServerExtensionInputs {
  readonly lifecycleEventsPath?: string | undefined;
  readonly runArtifactsDir?: string | undefined;
  readonly hilRepos?: readonly string[] | undefined;
}

export interface LiveServerExtensions {
  readonly lifecycleEventsPath?: string | undefined;
  readonly runArtifactsDir?: string | undefined;
  readonly hil?: HilRouteOptions | undefined;
}

/** Build optional SSE/artifact/HIL server options from CLI inputs without enabling HIL by default. */
export function buildLiveServerExtensions(
  inputs: LiveServerExtensionInputs,
): LiveServerExtensions {
  const repos = (inputs.hilRepos ?? [])
    .map((repo) => repo.trim())
    .filter((repo) => repo.length > 0);
  return {
    ...(inputs.lifecycleEventsPath
      ? { lifecycleEventsPath: inputs.lifecycleEventsPath }
      : {}),
    ...(inputs.runArtifactsDir
      ? { runArtifactsDir: inputs.runArtifactsDir }
      : {}),
    ...(repos.length > 0 ? { hil: { allowedRepositories: repos } } : {}),
  };
}

interface DaemonUpdateEvent {
  readonly status: FleetStatusReport;
  readonly collector?: { readonly cycleCount?: number | undefined } | undefined;
}

interface DaemonErrorEvent {
  readonly message: string;
  readonly observedAt: string;
}

function toRouteSafeRepoSlug(repository: string): string {
  const slug = repository
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return slug || "repo";
}

function eventTypeForPrStatus(status: string): {
  readonly eventType: string;
  readonly lifecycleStatus: string;
} {
  if (status === "READY") {
    return { eventType: "stage.completed", lifecycleStatus: "completed" };
  }
  if (status === "BLOCKED") {
    return {
      eventType: "human.action_required",
      lifecycleStatus: "waiting-human",
    };
  }
  return { eventType: "stage.progressed", lifecycleStatus: "running" };
}

/**
 * Subscribe to daemon `update` and `cycle-error` events and emit normalized SSE
 * transitions whenever repository PR states change or a cycle error occurs.
 */
export function bridgeDaemonEventsToSse(
  daemonEvents: EventEmitter,
  publishEvent: DashboardServerHandle["publishEvent"],
): () => void {
  const lastVerdictState = new Map<string, string>();
  let sequence = 0;

  const onUpdate = (state: DaemonUpdateEvent): void => {
    const cycleCount = state.collector?.cycleCount ?? 0;
    const activeKeys = new Set<string>();
    for (const repoStatus of state.status.repositories) {
      const repoSlug = toRouteSafeRepoSlug(repoStatus.repository);
      for (const verdict of repoStatus.verdicts) {
        const key = `${repoStatus.repository}#${verdict.number}`;
        activeKeys.add(key);
        const signature = `${verdict.status}:${verdict.headSha}`;
        if (lastVerdictState.get(key) === signature) continue;
        lastVerdictState.set(key, signature);
        sequence += 1;
        const mapped = eventTypeForPrStatus(verdict.status);
        publishEvent(
          {
            schemaVersion: 1,
            eventId: randomUUID(),
            eventType: mapped.eventType,
            timestamp: repoStatus.observedAt,
            repository: repoStatus.repository,
            stage: "pr-pipeline",
            status: mapped.lifecycleStatus,
            changeRef: {
              provider: "github",
              id: String(verdict.number),
              headSha: verdict.headSha,
            },
            runRef: {
              id: `cycle-${cycleCount}-${repoSlug}-pr-${verdict.number}`,
              runner: "github-actions",
              attempt: 1,
            },
            dispatchMetadata: {
              sequence,
              cycleCount,
              verdictStatus: verdict.status,
            },
          },
          { eventName: mapped.eventType },
        );
      }
    }
    for (const existingKey of lastVerdictState.keys()) {
      if (!activeKeys.has(existingKey)) lastVerdictState.delete(existingKey);
    }
  };

  const onError = (err: DaemonErrorEvent): void => {
    sequence += 1;
    publishEvent(
      {
        schemaVersion: 1,
        eventId: randomUUID(),
        eventType: "stage.failed",
        timestamp: err.observedAt,
        repository: "*",
        stage: "daemon-cycle",
        status: "failed",
        runRef: {
          id: `cycle-error-${sequence}`,
          runner: "github-actions",
          attempt: 1,
        },
        dispatchMetadata: { message: err.message },
      },
      { eventName: "stage.failed" },
    );
  };

  daemonEvents.on("update", onUpdate);
  daemonEvents.on("cycle-error", onError);
  return () => {
    daemonEvents.off("update", onUpdate);
    daemonEvents.off("cycle-error", onError);
  };
}
