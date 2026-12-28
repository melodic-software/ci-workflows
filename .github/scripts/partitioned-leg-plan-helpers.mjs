const SELECT_ENV_MAP = [
  ["stageFlags", "STAGE_FLAGS", ""],
  ["effectiveProvider", "EFFECTIVE_PROVIDER", ""],
  ["priorLeg", "PRIOR_LEG", ""],
  ["priorResult", "PRIOR_RESULT", ""],
  ["priorHandoff", "PRIOR_HANDOFF", ""],
  ["priorHandoffReason", "PRIOR_HANDOFF_REASON", ""],
  ["priorFailureClass", "PRIOR_FAILURE_CLASS", ""],
  ["partitionMatrixJson", "PARTITION_MATRIX", '{"partition":[]}'],
  ["outputsDir", "OUT_DIR", ""],
  ["otelDir", "OTEL_DIR", ""],
  ["runAttempt", "RUN_ATTEMPT", "1"],
];

export function buildPartitionPlan(candidatePartitions, pending, fallback, reason = "") {
  const run = pending.length > 0;
  return {
    run,
    pending,
    pendingMatrix: { partition: run ? pending : candidatePartitions.slice(0, 1) },
    fallbackReason: run ? reason : "",
    fallback: run ? fallback : undefined,
  };
}

export function resolvePriorFallbackReason(priorHandoffReason, validFallbackReasons) {
  const trimmed = String(priorHandoffReason || "").trim();
  return validFallbackReasons.has(trimmed) ? trimmed : "limit-stop";
}

export function isPrimaryKeyMissing(hasPrimaryKey, flags) {
  return String(hasPrimaryKey).trim().toLowerCase() === "false" || flags.primary === "false";
}

export function shouldFallbackSinglePartition(priorResult, priorHandoff, priorFailureClass) {
  return (
    priorHandoff === "true" || (priorResult === "failure" && priorFailureClass !== "max-turns")
  );
}

export function buildSelectPendingInput(env) {
  const input = {
    stage: env.STAGE || env.LANE || "",
    optionsJson: env.STAGE_OPTIONS_JSON,
    hasPrimaryKey: env.HAS_PRIMARY_KEY ?? "true",
    env,
  };
  for (const [key, envKey, fallback] of SELECT_ENV_MAP) {
    input[key] = env[envKey] || fallback;
  }
  return input;
}
