import { existsSync, readFileSync } from "node:fs";

import {
  type ActorCommitProvenance,
  type BlastRadiusFileInput,
  buildRiskDigestPayload,
  type DiffHunkSample,
  evaluateMergeRiskPolicy,
  formatRiskDigestMarkdown,
  type MergeRiskPolicyConfig,
  type MergeRiskPolicyDecisionSummary,
  type MergeRiskPolicyRuntimeContext,
  type OwnerReleaseVerificationInput,
  type RepositoryTrustFacts,
  type SemanticClassifierOutcome,
  verifyOwnerReleaseReceipt,
} from "#automation-core";

import { readTrustedList } from "../../check-trusted-trigger/trusted-actors.mjs";
import { asRecord } from "./auto-merge-snapshot.ts";
import type { resolveSemanticClassifierOutcomeFromPayload } from "./pr-verdict-artifacts.ts";

interface LoadedPolicyInput {
  readonly actor: Record<string, unknown>;
  readonly files: readonly BlastRadiusFileInput[];
  readonly hunks?: readonly DiffHunkSample[] | undefined;
  readonly repository?: RepositoryTrustFacts | undefined;
  readonly mergeRiskEnabled: boolean;
  readonly filesTruncated: boolean;
  readonly commitsTruncated: boolean;
  readonly config?: MergeRiskPolicyConfig | undefined;
}

type PolicyLoadResult =
  | { readonly status: "absent" }
  | { readonly status: "malformed"; readonly reason: string }
  | { readonly status: "loaded"; readonly input: LoadedPolicyInput };

function normalizePolicyFiles(raw: unknown): readonly BlastRadiusFileInput[] | null {
  if (!Array.isArray(raw)) return null;
  const files: BlastRadiusFileInput[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.filename !== "string" || rec.filename.trim() === "") continue;
    files.push({
      filename: rec.filename.trim(),
      ...(typeof rec.oldFilename === "string" ? { oldFilename: rec.oldFilename } : {}),
      ...(typeof rec.previousFilename === "string"
        ? { previousFilename: rec.previousFilename }
        : {}),
      ...(typeof rec.status === "string" ? { status: rec.status } : {}),
    });
  }
  return files;
}

function asStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((line): line is string => typeof line === "string") : [];
}

function asNumberArray(raw: unknown): number[] {
  return Array.isArray(raw) ? raw.filter((line): line is number => typeof line === "number") : [];
}

function normalizeRepository(raw: unknown): RepositoryTrustFacts | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  return { pinnedFirstPartyActions: asStringArray(rec.pinnedFirstPartyActions) };
}

function normalizePolicyHunks(raw: unknown): readonly DiffHunkSample[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const hunks: DiffHunkSample[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.filename !== "string" || rec.filename.trim() === "") continue;
    const removedIfBlockLines = asStringArray(rec.removedIfBlockLines);
    const addedIfBlockLines = asStringArray(rec.addedIfBlockLines);
    const documents = asRecord(rec.documents);
    hunks.push({
      filename: rec.filename.trim(),
      addedLines: asStringArray(rec.addedLines),
      removedLines: asStringArray(rec.removedLines),
      addedLineNumbers: asNumberArray(rec.addedLineNumbers),
      removedLineNumbers: asNumberArray(rec.removedLineNumbers),
      ...(documents === null ? {} : { documents: { base: documents.base, head: documents.head } }),
      ...(removedIfBlockLines.length > 0 ? { removedIfBlockLines } : {}),
      ...(addedIfBlockLines.length > 0 ? { addedIfBlockLines } : {}),
    });
  }
  return hunks;
}

function parseRawPolicyObject(raw: unknown): PolicyLoadResult {
  const rec = asRecord(raw);
  if (!rec) {
    return { status: "malformed", reason: "policy input is not a JSON object" };
  }
  const files = normalizePolicyFiles(rec.files);
  if (!files) {
    return { status: "malformed", reason: "policy input is missing a valid files array" };
  }
  const actor = asRecord(rec.actor) ?? {};
  const hunks = normalizePolicyHunks(rec.hunks);
  const repository = normalizeRepository(rec.repository);
  const config = asRecord(rec.config) as MergeRiskPolicyConfig | null;
  return {
    status: "loaded",
    input: {
      actor,
      files,
      ...(hunks === undefined ? {} : { hunks }),
      ...(repository === undefined ? {} : { repository }),
      mergeRiskEnabled: typeof rec.mergeRiskEnabled === "boolean" ? rec.mergeRiskEnabled : true,
      filesTruncated: Boolean(rec.filesTruncated),
      commitsTruncated: Boolean(rec.commitsTruncated),
      ...(config === null ? {} : { config }),
    },
  };
}

export function loadPolicyInputFromPayload(payload: Record<string, unknown>): PolicyLoadResult {
  if (payload.policyInput !== undefined) {
    return parseRawPolicyObject(payload.policyInput);
  }
  if (typeof payload.policyInputFile !== "string" || payload.policyInputFile.trim() === "") {
    return { status: "absent" };
  }
  if (!existsSync(payload.policyInputFile)) {
    return { status: "absent" };
  }
  try {
    const parsed = JSON.parse(readFileSync(payload.policyInputFile, "utf8")) as unknown;
    return parseRawPolicyObject(parsed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "malformed", reason: `failed to parse policy-input.json (${detail})` };
  }
}

export function buildOwnerReleaseInput(
  rawOwnerRelease: Record<string, unknown> | null,
  headSha: string,
  trustedOwnerIds: readonly number[],
): OwnerReleaseVerificationInput | undefined {
  if (rawOwnerRelease === null) return undefined;
  return {
    expectedHeadSha: headSha,
    reviews: Array.isArray(rawOwnerRelease.reviews) ? rawOwnerRelease.reviews : [],
    comments: Array.isArray(rawOwnerRelease.comments) ? rawOwnerRelease.comments : [],
    trustedOwnerIds,
    ...(typeof rawOwnerRelease.holdCreatedAt === "string"
      ? { holdCreatedAt: rawOwnerRelease.holdCreatedAt }
      : {}),
    ...(Array.isArray(rawOwnerRelease.escalatedReviews)
      ? { escalatedReviews: rawOwnerRelease.escalatedReviews.map(String) }
      : {}),
    ...(rawOwnerRelease.policy && typeof rawOwnerRelease.policy === "object"
      ? { policy: rawOwnerRelease.policy as OwnerReleaseVerificationInput["policy"] }
      : {}),
  };
}

function normalizeSingleCommit(item: unknown): ActorCommitProvenance | null {
  const rec = asRecord(item);
  if (!rec) return null;
  return {
    authorId: typeof rec.authorId === "number" ? rec.authorId : null,
    ...(typeof rec.authorLogin === "string" ? { authorLogin: rec.authorLogin } : {}),
    ...(typeof rec.authorType === "string" ? { authorType: rec.authorType } : {}),
    committerId: typeof rec.committerId === "number" ? rec.committerId : null,
    ...(typeof rec.committerLogin === "string" ? { committerLogin: rec.committerLogin } : {}),
    ...(typeof rec.committerType === "string" ? { committerType: rec.committerType } : {}),
    verified: Boolean(rec.verified),
  };
}

function normalizeActorCommits(raw: unknown): readonly ActorCommitProvenance[] {
  if (!Array.isArray(raw)) return [];
  const commits: ActorCommitProvenance[] = [];
  for (const item of raw) {
    const normalized = normalizeSingleCommit(item);
    if (normalized) commits.push(normalized);
  }
  return commits;
}

function buildActorTrustInput(
  actorRec: Record<string, unknown>,
  payload: Record<string, unknown>,
  trustedOwnerIds: readonly number[],
  commitsTruncated: boolean,
) {
  const isSameRepo =
    typeof actorRec.isSameRepo === "boolean" ? actorRec.isSameRepo : Boolean(payload.isSameRepo);
  const commits = normalizeActorCommits(actorRec.commits);
  return {
    isSameRepo,
    ...(typeof actorRec.authorLogin === "string" ? { authorLogin: actorRec.authorLogin } : {}),
    ...(typeof actorRec.authorId === "number" ? { authorId: actorRec.authorId } : {}),
    ...(typeof actorRec.authorIsBot === "boolean" ? { authorIsBot: actorRec.authorIsBot } : {}),
    ...(typeof actorRec.authorAssociation === "string"
      ? { authorAssociation: actorRec.authorAssociation }
      : {}),
    dependabotCommitsVerified: Boolean(payload.dependabotCommitsVerified),
    trustedOwnerIds,
    commits,
    ...(commitsTruncated ||
    (typeof actorRec.commitsTruncated === "boolean" && actorRec.commitsTruncated)
      ? { commitsTruncated: true }
      : {}),
  };
}

const BLOCKING_SECURITY_VERDICTS = new Set(["fail", "hold", "escalate"]);

function isDisabledLocalPass(params: {
  readonly input: LoadedPolicyInput;
  readonly decision: ReturnType<typeof evaluateMergeRiskPolicy>;
  readonly securityVerdict: string;
  readonly semanticClassifierOutcome?: SemanticClassifierOutcome | undefined;
}): boolean {
  const { input, decision, securityVerdict, semanticClassifierOutcome } = params;
  if (input.mergeRiskEnabled || input.filesTruncated || input.commitsTruncated) return false;
  if (decision.blastRadius.radius !== "reversible-local") return false;
  if (
    decision.changeDirection.direction === "control-weakening" ||
    decision.changeDirection.direction === "permission-widening"
  ) {
    return false;
  }
  if (BLOCKING_SECURITY_VERDICTS.has(securityVerdict)) return false;
  return !(
    semanticClassifierOutcome?.mode === "enforcing" && semanticClassifierOutcome.humanReviewRequired
  );
}

export function buildPolicyEvaluator(params: {
  readonly payload: Record<string, unknown>;
  readonly loaded: PolicyLoadResult;
  readonly headSha: string;
  readonly semanticClassifierOutcome?: SemanticClassifierOutcome | undefined;
  readonly ownerReleaseInput?: OwnerReleaseVerificationInput | undefined;
  readonly trustedOwnerIds: readonly number[];
}): ((ctx: MergeRiskPolicyRuntimeContext) => MergeRiskPolicyDecisionSummary) | undefined {
  if (params.loaded.status === "absent") return undefined;
  if (params.loaded.status === "malformed") {
    const reason = params.loaded.reason;
    return () =>
      Object.freeze({
        tier: "hold-critical",
        holdRequired: true,
        digestRequired: false,
        ownerReleaseApplied: false,
        reasons: Object.freeze([`${reason}; fail-closed requires human review`]),
        advisoryNotes: Object.freeze([]),
      });
  }

  const { input } = params.loaded;
  const actor = buildActorTrustInput(
    input.actor,
    params.payload,
    params.trustedOwnerIds,
    input.commitsTruncated,
  );
  const effectiveConfig: MergeRiskPolicyConfig = {
    requireVerifiedSecurityPass: true,
    ...input.config,
  };

  const dependabotTier = String(params.payload.dependabotTier ?? "not-dependabot");
  const dependabotAutoSkip =
    (dependabotTier === "auto" || dependabotTier === "auto-merge-candidate") &&
    !params.payload.runCodeReview &&
    !params.payload.runSecurityReview;

  return (runtimeCtx) => {
    const decision = evaluateMergeRiskPolicy({
      headSha: params.headSha,
      actor,
      files: input.files,
      ...(input.hunks === undefined ? {} : { hunks: input.hunks }),
      repository: input.repository,
      semanticClassifierOutcome: params.semanticClassifierOutcome,
      securityVerdict: runtimeCtx.securityVerdict,
      securityFindingsCount: runtimeCtx.securityFindingsCount,
      securityReviewInfraFailed: runtimeCtx.securityReviewInfraFailed,
      codeVerdict: runtimeCtx.codeVerdict,
      codeFindingsCount: runtimeCtx.codeFindingsCount,
      dependabotAutoSkip,
      filesTruncated: input.filesTruncated,
      commitsTruncated: input.commitsTruncated,
      ...(params.ownerReleaseInput === undefined ? {} : { ownerRelease: params.ownerReleaseInput }),
      config: effectiveConfig,
    });

    if (
      isDisabledLocalPass({
        input,
        decision,
        securityVerdict: runtimeCtx.securityVerdict,
        semanticClassifierOutcome: params.semanticClassifierOutcome,
      })
    ) {
      return Object.freeze({
        tier: "allow",
        holdRequired: false,
        digestRequired: false,
        ownerReleaseApplied: false,
        reasons: Object.freeze([
          "merge-risk stage disabled; only takeover, trust-root, CI, and critical paths are enforced",
        ]),
        advisoryNotes: Object.freeze([]),
      });
    }

    const digestMarkdown = decision.digestRequired
      ? formatRiskDigestMarkdown(
          buildRiskDigestPayload({
            repository: String(params.payload.repository ?? ""),
            prNumber: Number(params.payload.prNumber ?? 0),
            headSha: params.headSha,
            decision,
          }),
        )
      : undefined;

    const reasons =
      decision.holdRequired && decision.actorTrust.level === "untrusted-external"
        ? Object.freeze([...decision.reasons, `actor-trust: ${decision.actorTrust.reason}`])
        : decision.reasons;

    return Object.freeze({
      tier: decision.tier,
      holdRequired: decision.holdRequired,
      digestRequired: decision.digestRequired,
      ownerReleaseApplied: decision.ownerReleaseApplied,
      reasons,
      advisoryNotes: decision.advisoryNotes,
      ...(digestMarkdown === undefined ? {} : { digestMarkdown }),
    });
  };
}

export function resolvePolicyAndOwnerRelease(
  payload: Record<string, unknown>,
  headSha: string,
  semanticClassifierOutcome: ReturnType<typeof resolveSemanticClassifierOutcomeFromPayload>,
) {
  const rawOwnerRelease = asRecord(payload.ownerRelease);
  const loadedPolicy = loadPolicyInputFromPayload(payload);
  const needsTrustedHumans = rawOwnerRelease !== null || loadedPolicy.status === "loaded";
  const trustedOwnerIds = needsTrustedHumans
    ? [
        ...readTrustedList(process.env, (message: string) => {
          process.stderr.write(`::warning::${message}\n`);
        }).humans,
      ]
    : [];
  const ownerReleaseInput = buildOwnerReleaseInput(rawOwnerRelease, headSha, trustedOwnerIds);
  const ownerRelease =
    ownerReleaseInput === undefined ? undefined : verifyOwnerReleaseReceipt(ownerReleaseInput);
  const evaluatePolicy = buildPolicyEvaluator({
    payload,
    loaded: loadedPolicy,
    headSha,
    semanticClassifierOutcome,
    ownerReleaseInput,
    trustedOwnerIds,
  });
  return { ownerRelease, evaluatePolicy };
}
