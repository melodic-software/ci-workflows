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

export function computeBaseReviewFlags(env, isAutoTier) {
  const stage = env.STAGE || "all";
  const secCarriedForward = env.SEC_CARRIED_FORWARD === "true";
  const secSkip = !secCarriedForward && env.SEC_SKIP === "true";
  const secEligible =
    (stage === "all" || stage === "security-review") &&
    env.SEC_EN === "true" &&
    !isAutoTier &&
    !secCarriedForward;
  const specSkip = env.SPEC_SKIP === "true";
  return {
    runCode:
      (stage === "all" || stage === "code-review") &&
      env.CODE_EN === "true" &&
      !isAutoTier &&
      env.CODE_CARRIED_FORWARD !== "true",
    runSec: secEligible && !secSkip,
    secSkip,
    secSkipReason: secCarriedForward ? "" : env.SEC_SKIP_REASON || "",
    runSpec:
      (stage === "all" || stage === "spec-verify") &&
      env.SPEC_EN === "true" &&
      !specSkip,
    specSkip,
    runTriage:
      stage === "all" ||
      stage === "bugbot-triage" ||
      stage === "external-reviewers",
    runAutoMerge: stage === "all" && env.MERGE_EN === "true",
  };
}

/**
 * Record in every staged partition manifest whether `security-review` runs on this
 * head commit. When it does not, `code-review` reports security defects too.
 * An earlier pass that is carried forward did not see the new commits.
 */
export function handleSecurityCoverage(env) {
  const plan = JSON.parse(env.SECURITY_PLAN_JSON);
  const runs =
    computeBaseReviewFlags(plan, false).runSec && plan.SEC_DISABLED !== "true";
  for (const dir of collectPolicyTargetDirs(
    env.CONTEXT_DIR,
    env.PARTITIONS_OUT_DIR,
  )) {
    const file = path.join(dir, "manifest.json");
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.security_reviewed_separately = runs;
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2), "utf8");
  }
  return "";
}
