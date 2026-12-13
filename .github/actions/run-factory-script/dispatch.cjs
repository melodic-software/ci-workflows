"use strict";

const {
  compensateDossierTracker,
  emitDossierEvents,
  postDossierComment,
  stageDossierContext,
  stageDossierFiles,
} = require("../../scripts/factory-dossier-ops.cjs");
const {
  applyIntakeTriage,
  postIntakeComment,
  stageIntakeContext,
} = require("../../scripts/factory-intake-ops.cjs");
const {
  fetchPrMetadataAndThreads,
  publishPrVerdict,
} = require("../../scripts/factory-pr-pipeline-ops.cjs");
const {
  fetchPrecheckContext,
} = require("../../scripts/factory-precheck-fetch.cjs");
const {
  collectBufferedFindings,
  emitSweepProposals,
  measureSweepWindow,
  openSweepPullRequest,
  preflightSweepEnablement,
  stageSweepCheckpoint,
  stageSweepSummary,
} = require("../../scripts/factory-sweep-ops.cjs");
const {
  publishUnblockUpdate,
  resolveAllowlistedThreads,
  stageUnblockPublish,
} = require("../../scripts/factory-unblock-ops.cjs");
const {
  fetchCandidateQueue,
  fetchOrgPrTemplate,
  stageWorkContext,
} = require("../../scripts/factory-work-ops.cjs");
const { selectPendingShards } = require("../../scripts/sharded-leg-ops.cjs");

const OPERATIONS = Object.freeze({
  "dossier:compensate": compensateDossierTracker,
  "dossier:emit-events": emitDossierEvents,
  "dossier:post-comment": postDossierComment,
  "dossier:precheck-fetch": fetchPrecheckContext,
  "dossier:stage-context": stageDossierContext,
  "dossier:stage-files": stageDossierFiles,
  "intake:apply-triage": applyIntakeTriage,
  "intake:post-comment": postIntakeComment,
  "intake:stage-context": stageIntakeContext,
  "pr-pipeline:fetch-metadata": fetchPrMetadataAndThreads,
  "pr-pipeline:publish-verdict": publishPrVerdict,
  "sharded-leg:select-pending": selectPendingShards,
  "sweep:collect-findings": collectBufferedFindings,
  "sweep:emit-proposals": emitSweepProposals,
  "sweep:measure-window": measureSweepWindow,
  "sweep:open-pr": openSweepPullRequest,
  "sweep:preflight": preflightSweepEnablement,
  "sweep:stage-checkpoint": stageSweepCheckpoint,
  "sweep:stage-summary": stageSweepSummary,
  "unblock:publish-update": publishUnblockUpdate,
  "unblock:resolve-threads": resolveAllowlistedThreads,
  "unblock:stage-publish": stageUnblockPublish,
  "work:fetch-org-pr-template": fetchOrgPrTemplate,
  "work:fetch-queue": fetchCandidateQueue,
  "work:precheck-fetch": fetchPrecheckContext,
  "work:stage-context": stageWorkContext,
});

async function dispatchFactoryScript(operationId, runtime) {
  const key = typeof operationId === "string" ? operationId.trim() : "";
  if (!Object.hasOwn(OPERATIONS, key)) {
    throw new Error(`Unsupported factory github-script operation: ${key}`);
  }
  return await OPERATIONS[key](runtime);
}

module.exports = { OPERATIONS, dispatchFactoryScript };
