/**
 * Strict allowlists, input validators, and capability resolution for local HIL routes.
 */

import { randomBytes, randomUUID } from "node:crypto";
import type { LifecycleEvent } from "./console-types.ts";

export const REPOSITORY_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
export const GIT_REF_PATTERN =
  /^(?:refs\/heads\/)?[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const MAX_DISPATCH_INPUTS = 20;
const MAX_INPUT_VALUE_LEN = 1000;

export const ALLOWED_HIL_WORKFLOWS = Object.freeze([
  "explore.yml",
  "research.yml",
  "triage-work-item.yml",
  "implement-work-item.yml",
  "review-pull-request.yml",
  "unblock-pull-request.yml",
  "simplify-code.yml",
  "tidy-code.yml",
  "scan-architecture.yml",
  "run-mutation-tests.yml",
  "admit-work-items.yml",
  "analyze-telemetry.yml",
  "merge-pull-request.yml",
  "run-checks.yml",
] as const);

export const ALLOWED_HIL_LABELS = Object.freeze([
  "needs-exploration",
  "needs-research",
  "needs-simplification",
  "needs-owner-decision",
  "needs-human",
  "agent-ready",
  "do-not-merge",
] as const);

export const ALLOWED_DISPATCH_INPUT_KEYS = Object.freeze([
  "issue-number",
  "pr-number",
  "work-item-id",
  "targets",
  "scope",
  "command-label",
  "stage",
  "engines",
  "provider",
  "model",
  "capability-tier",
  "effort",
  "harness",
  "head-sha",
  "lookback-days",
  "max-concurrent",
  "pipeline-outcome",
  "verify-hold",
  "config-path",
  "traceparent",
  "preamble",
  "dry-run",
  "reason",
] as const);

export const WORKFLOW_STAGE_MAP: Readonly<Record<string, string>> =
  Object.freeze({
    "explore.yml": "dossier",
    "research.yml": "dossier",
    "triage-work-item.yml": "intake",
    "implement-work-item.yml": "work",
    "review-pull-request.yml": "pr-pipeline",
    "run-checks.yml": "pr-pipeline",
    "unblock-pull-request.yml": "unblock",
    "merge-pull-request.yml": "merge",
    "admit-work-items.yml": "sweep",
  });

export interface HilExecFileResult {
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
}

export type HilExecFileImpl = (
  file: string,
  args: readonly string[],
  options: { readonly shell: false; readonly timeout?: number | undefined },
) => Promise<HilExecFileResult | undefined>;

export interface HilRouteOptions {
  readonly enabled?: boolean | undefined;
  readonly allowDispatch?: boolean | undefined;
  readonly allowSignal?: boolean | undefined;
  readonly allowedRepositories?: readonly string[] | undefined;
  readonly allowedWorkflows?: readonly string[] | undefined;
  readonly allowedRefs?: readonly string[] | undefined;
  readonly allowedDispatchInputs?: readonly string[] | undefined;
  readonly execFileImpl?: HilExecFileImpl | undefined;
  readonly nowIso?: (() => string) | undefined;
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidRepositoryName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    REPOSITORY_PATTERN.test(value) &&
    !value.includes("..")
  );
}

export function isValidGitRef(
  value: unknown,
  allowedRefs: readonly string[] | undefined,
): value is string {
  if (typeof value !== "string") return false;
  if (
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("//") ||
    value.endsWith("/") ||
    value.endsWith(".lock")
  ) {
    return false;
  }
  if (!GIT_REF_PATTERN.test(value)) return false;
  if (allowedRefs && allowedRefs.length > 0 && !allowedRefs.includes(value)) {
    return false;
  }
  return true;
}

export function resolveAllowedSet(
  canonical: readonly string[],
  override: readonly string[] | undefined,
): ReadonlySet<string> {
  if (!override || override.length === 0) {
    return new Set(canonical);
  }
  const canonicalSet = new Set(canonical);
  return new Set(override.filter((item) => canonicalSet.has(item)));
}

export function validateDispatchInputs(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
):
  | { readonly ok: true; readonly inputs: Record<string, string> }
  | { readonly ok: false; readonly error: string } {
  if (raw === undefined) return { ok: true, inputs: {} };
  if (!isPlainObject(raw)) {
    return { ok: false, error: "inputs must be a JSON object" };
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_DISPATCH_INPUTS) {
    return { ok: false, error: "Too many dispatch inputs" };
  }
  const out: Record<string, string> = {};
  for (const [key, val] of entries) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `Input key "${key}" is not allowlisted` };
    }
    if (
      typeof val !== "string" &&
      !(typeof val === "number" && Number.isFinite(val)) &&
      typeof val !== "boolean"
    ) {
      return { ok: false, error: `Input "${key}" must be a scalar value` };
    }
    const strVal = String(val);
    if (strVal.length > MAX_INPUT_VALUE_LEN || /[\0\r\n]/u.test(strVal)) {
      return {
        ok: false,
        error: `Input "${key}" contains invalid characters or length`,
      };
    }
    if (
      (key === "issue-number" || key === "pr-number") &&
      strVal !== "" &&
      !/^[1-9]\d{0,7}$/u.test(strVal)
    ) {
      return { ok: false, error: `Input "${key}" must be a positive integer` };
    }
    if (
      key === "head-sha" &&
      strVal !== "" &&
      !/^[0-9a-f]{40}$/u.test(strVal)
    ) {
      return {
        ok: false,
        error: 'Input "head-sha" must be a 40-hex commit SHA',
      };
    }
    out[key] = strVal;
  }
  return { ok: true, inputs: out };
}

export function buildHilCapabilities(hil: HilRouteOptions | undefined) {
  const allowedRepos = (hil?.allowedRepositories ?? []).filter(
    isValidRepositoryName,
  );
  const enabled = hil?.enabled !== false && allowedRepos.length > 0;
  return {
    dispatch: enabled && hil?.allowDispatch !== false,
    signal: enabled && hil?.allowSignal !== false,
    allowedRepos,
    allowedWorkflows: [
      ...resolveAllowedSet(ALLOWED_HIL_WORKFLOWS, hil?.allowedWorkflows),
    ],
  };
}

function createTraceparent(): string {
  return `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`;
}

export function buildDispatchLifecycleEvent(params: {
  readonly repository: string;
  readonly workflow: string;
  readonly ref: string;
  readonly inputs: Record<string, string>;
  readonly nowIso: string;
}): LifecycleEvent {
  const eventId = `dispatch-${randomUUID()}`;
  const prNum = params.inputs["pr-number"];
  const issueNum = params.inputs["issue-number"];
  const itemPath = prNum
    ? `pull/${prNum}`
    : issueNum
      ? `issues/${issueNum}`
      : "actions";
  const wfUrl = `https://github.com/${params.repository}/actions/workflows/${params.workflow}`;
  return {
    schemaVersion: 1,
    eventId,
    eventType: "stage.queued",
    timestamp: params.nowIso,
    traceparent: createTraceparent(),
    repository: params.repository,
    stage:
      WORKFLOW_STAGE_MAP[params.workflow] ??
      params.workflow.replace(/\.ya?ml$/u, ""),
    status: "queued",
    workItemRef: {
      provider: "github",
      id:
        prNum ?? issueNum ?? params.inputs["work-item-id"] ?? params.repository,
      url: `https://github.com/${params.repository}/${itemPath}`,
    },
    runRef: { id: eventId, url: wfUrl, runner: "hil-console", attempt: 1 },
    deepLinks: [{ label: `Workflow ${params.workflow}`, url: wfUrl }],
    dispatchMetadata: {
      source: "hil-console",
      workflow: params.workflow,
      ref: params.ref,
      inputs: params.inputs,
    },
  };
}

export function buildSignalLifecycleEvent(params: {
  readonly repository: string;
  readonly targetKind: "issue" | "pull_request";
  readonly targetNumber: number;
  readonly action: "add-label" | "remove-label";
  readonly label: string;
  readonly nowIso: string;
}): LifecycleEvent {
  const eventId = `signal-${randomUUID()}`;
  const pathKind = params.targetKind === "issue" ? "issues" : "pull";
  const targetUrl = `https://github.com/${params.repository}/${pathKind}/${params.targetNumber}`;
  return {
    schemaVersion: 1,
    eventId,
    eventType:
      params.action === "add-label" ? "signal.applied" : "signal.removed",
    timestamp: params.nowIso,
    traceparent: createTraceparent(),
    repository: params.repository,
    stage: "signal",
    status: "completed",
    workItemRef: {
      provider: "github",
      id: `${params.targetKind}#${params.targetNumber}`,
      url: targetUrl,
    },
    runRef: { id: eventId, url: targetUrl, runner: "hil-console", attempt: 1 },
    deepLinks: [
      { label: `${params.targetKind} #${params.targetNumber}`, url: targetUrl },
    ],
    dispatchMetadata: {
      source: "hil-console",
      targetKind: params.targetKind,
      targetNumber: params.targetNumber,
      action: params.action,
      label: params.label,
    },
  };
}
