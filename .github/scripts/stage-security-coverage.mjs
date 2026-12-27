import fs from "node:fs";
import path from "node:path";

export function collectPolicyTargetDirs(contextDir, partitionsDir) {
  if (!contextDir || !fs.existsSync(contextDir)) {
    throw new Error(`CONTEXT_DIR does not exist: ${contextDir || "(unset)"}`);
  }
  const dirs = [contextDir];
  if (!partitionsDir || !fs.existsSync(partitionsDir)) {
    return dirs;
  }
  dirs.push(partitionsDir);
  for (const entry of fs.readdirSync(partitionsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      dirs.push(path.join(partitionsDir, entry.name));
    }
  }
  return dirs;
}

export function stageSelected(env, ...stages) {
  return ["all", ...stages].includes(env.STAGE || "all");
}

/** The one rule for whether `security-review` runs on this head commit. */
export function runsSecurityReview({
  selected,
  enabled,
  skipped = false,
  carriedForward = false,
  isAutoTier = false,
  claudeDisabled = false,
}) {
  return selected && enabled && !skipped && !carriedForward && !isAutoTier && !claudeDisabled;
}

function readSecurityPlan(env) {
  const carriedForward = env.SEC_CARRIED_FORWARD === "true";
  return {
    selected: stageSelected(env, "security-review"),
    enabled: env.SEC_EN === "true",
    skipped: !carriedForward && env.SEC_SKIP === "true",
    carriedForward,
  };
}

export function computeBaseReviewFlags(env, isAutoTier) {
  const security = { ...readSecurityPlan(env), isAutoTier };
  const secSkip = security.skipped;
  const skipIsTheReason = secSkip && runsSecurityReview({ ...security, skipped: false });
  const specSkip = env.SPEC_SKIP === "true";
  return {
    runCode:
      stageSelected(env, "code-review") &&
      env.CODE_EN === "true" &&
      !isAutoTier &&
      env.CODE_CARRIED_FORWARD !== "true",
    runSec: runsSecurityReview(security),
    secSkip,
    secSkipReason: skipIsTheReason ? env.SEC_SKIP_REASON || "" : "",
    runSpec: stageSelected(env, "spec-verify") && env.SPEC_EN === "true" && !specSkip,
    specSkip,
    runTriage: stageSelected(env, "bugbot-triage", "external-reviewers"),
    runAutoMerge: stageSelected(env) && env.MERGE_EN === "true",
  };
}

/**
 * Record in every staged partition manifest whether `security-review` runs on this
 * head commit. When it does not, `code-review` reports security defects too.
 * An earlier pass that is carried forward did not see the new commits.
 */
export function handleSecurityCoverage(env) {
  const plan = JSON.parse(env.SECURITY_PLAN_JSON);
  const runs = runsSecurityReview({
    ...readSecurityPlan(plan),
    claudeDisabled: plan.SEC_DISABLED === "true",
  });
  for (const dir of collectPolicyTargetDirs(env.CONTEXT_DIR, env.PARTITIONS_OUT_DIR)) {
    const file = path.join(dir, "manifest.json");
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.security_reviewed_separately = runs;
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2), "utf8");
  }
  return "";
}
