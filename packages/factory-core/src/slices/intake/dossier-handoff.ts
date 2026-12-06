/**
 * Pure schema builder and fail-closed resolver for the
 * `factory-intake -> factory-dossier` `workflow_run` handoff artifact.
 */

export const INTAKE_DOSSIER_HANDOFF_ARTIFACT_NAME =
  "factory-intake-dossier-handoff";

export const INTAKE_DOSSIER_HANDOFF_FILENAME = "handoff.json";

export const VALID_HANDOFF_COMMAND_LABELS = Object.freeze([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
  "all",
] as const);

export type HandoffCommandLabel = (typeof VALID_HANDOFF_COMMAND_LABELS)[number];

const VALID_COMMAND_SET = new Set<string>(VALID_HANDOFF_COMMAND_LABELS);
const W3C_TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/u;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

export interface IntakeDossierHandoffInput {
  readonly issueNumber: number;
  readonly commandLabel: string;
  readonly traceparent?: string | undefined;
}

export interface IntakeDossierHandoffPayload {
  readonly issueNumber: number;
  readonly commandLabel: HandoffCommandLabel;
  readonly traceparent: string;
}

export interface ResolveIntakeDossierHandoffInput {
  readonly runConclusion?: string | undefined;
  readonly artifactFound?: boolean | undefined;
  readonly rawPayload?: unknown;
}

export interface IntakeDossierHandoffDecision {
  readonly shouldInvoke: boolean;
  readonly reason: string;
  readonly issueNumber: string;
  readonly commandLabel: string;
  readonly traceparent: string;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isValidOptionalTraceparent(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "") return true;
  const match = W3C_TRACEPARENT_RE.exec(trimmed);
  if (!match) return false;
  return match[1] !== ZERO_TRACE_ID && match[2] !== ZERO_SPAN_ID;
}

function rejectHandoff(reason: string): IntakeDossierHandoffDecision {
  return Object.freeze({
    shouldInvoke: false,
    reason,
    issueNumber: "",
    commandLabel: "",
    traceparent: "",
  });
}

export function buildIntakeDossierHandoffPayload(
  input: IntakeDossierHandoffInput,
): IntakeDossierHandoffPayload {
  if (!isPositiveSafeInteger(input.issueNumber)) {
    throw new Error("handoff issueNumber must be a positive safe integer");
  }
  const commandLabel = String(input.commandLabel ?? "").trim();
  if (!VALID_COMMAND_SET.has(commandLabel)) {
    throw new Error(
      `handoff commandLabel must be one of ${VALID_HANDOFF_COMMAND_LABELS.join(", ")}`,
    );
  }
  const rawTraceparent =
    input.traceparent === undefined ? "" : input.traceparent;
  if (!isValidOptionalTraceparent(rawTraceparent)) {
    throw new Error(
      "handoff traceparent must be empty or valid W3C traceparent",
    );
  }
  return Object.freeze({
    issueNumber: input.issueNumber,
    commandLabel: commandLabel as HandoffCommandLabel,
    traceparent: rawTraceparent.trim(),
  });
}

export function resolveIntakeDossierHandoff(
  input: ResolveIntakeDossierHandoffInput,
): IntakeDossierHandoffDecision {
  const conclusion = String(input.runConclusion ?? "")
    .trim()
    .toLowerCase();
  if (conclusion !== "success") {
    return rejectHandoff("source-run-not-success");
  }
  if (
    input.artifactFound === false ||
    input.rawPayload === undefined ||
    input.rawPayload === null ||
    input.rawPayload === ""
  ) {
    return rejectHandoff("handoff-artifact-missing");
  }

  let parsed: unknown = input.rawPayload;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return rejectHandoff("invalid-handoff-json");
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return rejectHandoff("invalid-handoff-json");
  }

  const record = parsed as Record<string, unknown>;
  if (!isPositiveSafeInteger(record.issueNumber)) {
    return rejectHandoff("invalid-issue-number");
  }
  if (
    typeof record.commandLabel !== "string" ||
    !VALID_COMMAND_SET.has(record.commandLabel)
  ) {
    return rejectHandoff("invalid-command-label");
  }
  const rawTrace = record.traceparent === undefined ? "" : record.traceparent;
  if (!isValidOptionalTraceparent(rawTrace)) {
    return rejectHandoff("invalid-traceparent");
  }

  return Object.freeze({
    shouldInvoke: true,
    reason: "valid-handoff",
    issueNumber: String(record.issueNumber),
    commandLabel: record.commandLabel,
    traceparent: rawTrace.trim(),
  });
}
