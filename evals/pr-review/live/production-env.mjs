import path from "node:path";

import { DEFAULT_STAGE_ROUTING, SECTIONED_PROMPT_STAGES } from "#automation-core/config";

export const OWNER = "melodic-software";

const PRODUCTION_PROMPT_FILES = JSON.stringify(
  Object.fromEntries(
    SECTIONED_PROMPT_STAGES.map((stage) => [stage, DEFAULT_STAGE_ROUTING[stage].prompt]),
  ),
);

export function productionEnv(caseDef, { dir, standardsRoot }) {
  const at = (name) => path.join(dir, name);
  return {
    GITHUB_WORKSPACE: at("base"),
    GITHUB_REPOSITORY: `${OWNER}/${caseDef.repo}`,
    GITHUB_STEP_SUMMARY: "",
    STANDARDS_REF: caseDef.standardsRef,
    STANDARDS_DIR: standardsRoot,
    HEAD_SHA: caseDef.headSha,
    MERGE_BASE: caseDef.baseSha,
    EVENT_BASE_REF: caseDef.baseRef,
    EVENT_BASE_SHA: caseDef.baseSha,
    DEFAULT_BRANCH: caseDef.baseRef,
    OWNER_THREAT_MODEL_PREFETCHED: "true",
    ALL_AI_DISABLED: "false",
    META_FILE: at("pr-meta.json"),
    COMBINED_DIFF_FILE: at("pr-combined.bin"),
    RAW_FILE: at("pr-raw.tsv"),
    NUMSTAT_FILE: at("pr-numstat.tsv"),
    SELECT_PAYLOAD: at("select-paths-payload.json"),
    PATHS_FILE: at("paths-to-fetch.nul"),
    RENAMES_FILE: at("edited-renames.nul"),
    PATCH_FILE: at("pr-full.patch"),
    PARTITION_PAYLOAD: at("partition-payload.json"),
    RISK_FILE: at("merge-risk-input.json"),
    CONTEXT_ARTIFACT: "context",
    PARTITIONS_ARTIFACT: "partitions",
    CONTEXT_DIR: at("pr-context"),
    PARTITIONS_OUT_DIR: at("pr-partitions"),
    PROMPT_FILES: PRODUCTION_PROMPT_FILES,
  };
}
