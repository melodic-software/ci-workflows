import type { ReviewStatePayload } from "./index.ts";

export const BASE_SHA = "1".repeat(40);
export const MERGE_BASE = "2".repeat(40);
export const ORIGIN_SHA = "a1b2c3d4e5f6".padEnd(40, "0");
export const PRIOR_HEAD_SHA = "b2c3d4e5f6a1".padEnd(40, "0");
export const CURRENT_HEAD_SHA = "c3d4e5f6a1b2".padEnd(40, "0");
export const POLICY_DIGEST = "f".repeat(64);
export const HASH_P1 = "1".repeat(64);
export const HASH_P2 = "2".repeat(64);
export const HASH_P2_MOD = "3".repeat(64);

export const FOLLOW_UP_CONFIG = {
  enabled: true,
  partitionCache: true,
  carryForwardSecurityOnNonSensitiveDelta: true,
  allowTestOnlyDelta: false,
  followUpMode: "delta-focused" as const,
  convergeAfterRound: 2,
};

export function makeState(overrides: Partial<ReviewStatePayload> = {}): ReviewStatePayload {
  return {
    schema_version: 2,
    repository: "melodic-software/claude-code-plugins",
    pr_number: 42,
    run_id: 9001,
    run_attempt: 1,
    round: 1,
    base_ref: "main",
    base_sha: BASE_SHA,
    merge_base: MERGE_BASE,
    head_sha: PRIOR_HEAD_SHA,
    origin_security_reviewed_sha: ORIGIN_SHA,
    merge_risk_tier: "medium",
    policy_digest: POLICY_DIGEST,
    unseen_files: [],
    coverage_complete: true,
    code_review: {
      verdict: "pass",
      provenance: "",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
      ],
    },
    security_review: {
      verdict: "pass",
      provenance: "",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
      ],
    },
    ...overrides,
  };
}
