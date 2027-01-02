import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { type ReducedPipelineVerdicts, reducePrPipelineVerdicts } from "#automation-core";

import { publishPrVerdict } from "../../scripts/automation-pr-review-ops.mjs";
import { executeCommandAsync } from "./cli.ts";
import { loadPrVerdictArtifacts } from "./commands/pr-verdict-artifacts.ts";
import {
  headingForOutcome,
  inlineText,
  renderVerdictCommentIfRequested,
} from "./commands/pr-verdict-comment.ts";
import { buildHoldReleaseLines, buildPolicyReasonLines } from "./commands/pr-verdict-report.ts";
import { withEnv } from "./test-helpers.ts";

const BASE_REDUCED: ReducedPipelineVerdicts = {
  pipelineOutcome: "pass",
  codeVerdict: "pass",
  codeProvenance: "",
  codeFindingsCount: 0,
  securityVerdict: "pass",
  securityProvenance: "",
  securitySkipReason: "",
  securityFindingsCount: 0,
  specStatus: "skip",
  specProvenance: "",
  verifyHold: false,
  shouldSetFailed: false,
  partitionsEvaluated: 1,
  failureReasons: [],
  holdReasons: [],
  degradedReasons: [],
  advisoryReasons: [],
  findingsSummary: [],
};

test("headingForOutcome reflects spec hold, advisory warnings, and findings accurately", () => {
  assert.equal(headingForOutcome(BASE_REDUCED), "Pull Request Review Passed");
  assert.equal(
    headingForOutcome({ ...BASE_REDUCED, specStatus: "hold" }),
    "Pull Request Review Passed (Spec Hold)",
  );
  assert.equal(
    headingForOutcome({ ...BASE_REDUCED, verifyHold: true }),
    "Pull Request Review Passed (Spec Hold)",
  );
  assert.equal(
    headingForOutcome({ ...BASE_REDUCED, advisoryReasons: ["spec-verify failed (advisory)"] }),
    "Pull Request Review Passed with Warnings",
  );
  assert.equal(
    headingForOutcome({ ...BASE_REDUCED, codeFindingsCount: 1 }),
    "Pull Request Review Passed with Warnings",
  );
  assert.equal(
    headingForOutcome({ ...BASE_REDUCED, specStatus: "fail" }),
    "Pull Request Review Passed with Warnings",
  );
  assert.equal(
    headingForOutcome({ ...BASE_REDUCED, pipelineOutcome: "hold" }),
    "Pull Request Review On Hold",
  );
  assert.equal(
    headingForOutcome({ ...BASE_REDUCED, pipelineOutcome: "fail" }),
    "Pull Request Review Failed",
  );
});

test("a review that did not complete says so and asks for a local review", () => {
  const skipped = {
    ...BASE_REDUCED,
    codeVerdict: "skip",
    codeProvenance: "degraded-deterministic",
    degradedReasons: ["code-review skipped (AI providers rate-limited)"],
  };
  const both = { ...skipped, securityProvenance: "automation-off-deterministic" };
  assert.equal(headingForOutcome(skipped), "Code Review Did Not Complete");
  assert.equal(headingForOutcome(both), "Code and Security Review Did Not Complete");
  assert.match(
    buildPolicyReasonLines(both).join("\n"),
    /does not block the merge.*reviews the diff locally/u,
  );
  assert.equal(
    headingForOutcome({ ...both, pipelineOutcome: "fail" }),
    "Pull Request Review Failed",
  );
  assert.doesNotMatch(buildPolicyReasonLines(BASE_REDUCED).join("\n"), /locally/u);
  const byCodex = { ...BASE_REDUCED, codeProvenance: "codex-fallback" };
  assert.equal(headingForOutcome(byCodex), "Pull Request Review Passed");
});

test("a releasable hold names the commit and the label that releases it", () => {
  const headSha = "a1b2c3d4e5f6789012345678901234567890abcd";
  const render = (verdicts: Partial<ReducedPipelineVerdicts>) =>
    buildHoldReleaseLines({ ...BASE_REDUCED, ...verdicts }, headSha).join("\n");
  const riskHold = render({ pipelineOutcome: "hold", mergeRiskHold: true });
  assert.match(riskHold, /release commit `a1b2c3d`, the owner removes the `needs-human` label/u);
  assert.match(riskHold, /newer commit/u);
  const reviewHold = render({ pipelineOutcome: "hold", mergeRiskHold: false });
  assert.match(reviewHold, /newer commit/u);
  assert.doesNotMatch(reviewHold, /`/u);
  assert.equal(render({}), "");
});

test("the comment on a held visible change names the missing pictures, from the answer of the check to the text", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-visible-"));
  const headSha = "a".repeat(40);
  const commentOutFile = path.join(tmp, "comment.md");
  const answer = {
    head_sha: headSha,
    humanReviewRequired: false,
    axis: "none",
    confidence: 0.68,
    scopeDeltaChanged: true,
    rationale: "Two menus show a new line.",
    evidencePaths: [],
  };
  const review = async (
    visibleChange: Readonly<Record<string, unknown>>,
    risk: Readonly<Record<string, unknown>> = {},
    pullRequest: Readonly<Record<string, unknown>> = { repository: "acme/my_app", prNumber: 7 },
  ) => {
    writeFileSync(
      path.join(tmp, "automation-structured-output-merge-risk-classifier-p01-primary-1.json"),
      JSON.stringify({ ...answer, ...risk, visibleChange }),
    );
    const { outputs } = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      workspaceDir: tmp,
      payload: {
        ...pullRequest,
        headSha,
        ctxResult: "success",
        stage: "all",
        securitySensitive: false,
        structuredOutputsDir: tmp,
        semanticClassifier: { run: true, mode: "enforcing" },
        commentOutFile,
      },
    });
    const { pipelineOutcome } = JSON.parse(outputs["result-json"] ?? "");
    return { pipelineOutcome, comment: readFileSync(commentOutFile, "utf8") };
  };
  try {
    const missing = ["the label menu", "the issue form"];
    const held = await review({ status: "new", approvedIn: "", missingPictures: missing });
    assert.equal(held.pipelineOutcome, "hold");
    assert.match(
      held.comment,
      /- Hold: visible change that the owner has not approved: Two menus show a new line\. Missing pictures: the label menu; the issue form\n/u,
    );
    const shown = await review({ status: "new", approvedIn: "", missingPictures: [] });
    assert.match(shown.comment, /- Hold: visible change .* No picture is missing\n/u);
    const none = await review({ status: "none", approvedIn: "", missingPictures: [] });
    assert.equal(none.pipelineOutcome, "pass");
    const approvedIn = "https://github.com/acme/my_app/issues/12#issuecomment-34";
    const before = await review({ status: "approved", approvedIn, missingPictures: [] });
    assert.equal(before.pipelineOutcome, "pass");
    assert.ok(before.comment.includes(`approved this look in ${approvedIn} (`), before.comment);
    const heldForRisk = await review(
      { status: "approved", approvedIn, missingPictures: [] },
      { humanReviewRequired: true, axis: "intent-change", confidence: 0.9 },
    );
    assert.equal(heldForRisk.pipelineOutcome, "hold");
    assert.ok(
      heldForRisk.comment.includes(`approved this look in ${approvedIn} (`),
      heldForRisk.comment,
    );
    for (const [pullRequest, reason] of [
      [{ repository: "other/my_app", prNumber: 7 }, /- Hold: .*repository of another owner/u],
      [{ repository: "acme/my_app", prNumber: 12 }, /- Hold: .*address of this pull request/u],
      [{}, /- Hold: .*cannot be checked/u],
    ] as const) {
      const refused = await review(
        { status: "approved", approvedIn, missingPictures: [] },
        {},
        pullRequest,
      );
      assert.equal(refused.pipelineOutcome, "hold");
      assert.match(refused.comment, reason);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a hold with an approval environment names the waiting request instead of the label", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-approval-"));
  const commentOutFile = path.join(tmp, "comment.md");
  const render = (verdicts: Partial<ReducedPipelineVerdicts>, approvalEnvironment?: string) => {
    const isOffered = renderVerdictCommentIfRequested(
      { commentOutFile, repository: "acme/app", runId: 7, approvalEnvironment },
      { ...BASE_REDUCED, pipelineOutcome: "hold", mergeRiskHold: true, ...verdicts },
      "a".repeat(40),
    );
    return { isOffered, comment: readFileSync(commentOutFile, "utf8") };
  };
  try {
    const gated = render({}, "merge-approval");
    assert.ok(gated.isOffered);
    assert.match(
      gated.comment,
      /approves the waiting \[`merge-approval` request\]\(\S+\/acme\/app\/actions\/runs\/7\)/u,
    );
    assert.doesNotMatch(gated.comment, /label/u);
    const reasoned = render({ holdReasons: ["loosens a rule"] }, "merge-approval");
    assert.match(
      reasoned.comment,
      /<details open>\n<summary>Details<\/summary>\n\n- Hold: loosens a rule\n/u,
    );
    const labeled = render({});
    assert.ok(labeled.isOffered);
    assert.match(labeled.comment, /removes the `needs-human` label/u);
    const refused = render({ releaseBlocked: true }, "merge-approval");
    assert.ok(!refused.isOffered);
    assert.doesNotMatch(refused.comment, /approves|needs-human/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a hold that waits for an approving review says how to release it and how to have it changed", () => {
  const render = (verdicts: Partial<ReducedPipelineVerdicts>, approvingReview = true) =>
    buildHoldReleaseLines(
      { ...BASE_REDUCED, pipelineOutcome: "hold", mergeRiskHold: true, ...verdicts },
      "a".repeat(40),
      { approvingReview, approval: "[`merge-approval` request](https://example.com)" },
    ).join("\n");
  assert.match(
    render({}),
    /^- To release commit `a{7}`, the owner approves the pull request\. To have it changed, the owner requests changes and says what to change\./u,
  );
  assert.doesNotMatch(render({}), /merge-approval|label/u);
  assert.doesNotMatch(render({ releaseBlocked: true }), /approves|label/u);
  assert.match(render({}, false), /approves the waiting \[`merge-approval` request\]/u);
});

test("a hold for a file that no reviewer was shown says how to release it unless a reviewer asks for a person", () => {
  const render = (verdicts: Partial<ReducedPipelineVerdicts>) =>
    buildHoldReleaseLines(
      { ...BASE_REDUCED, pipelineOutcome: "hold", mergeRiskHold: true, ...verdicts },
      "a".repeat(40),
      { coverageBlocked: true },
    ).join("\n");
  assert.match(render({}), /Split the change.*\n.*To release commit `a{7}`/u);
  assert.doesNotMatch(render({ codeVerdict: "escalate" }), /To release/u);
  assert.doesNotMatch(render({ mergeRiskHold: false }), /To release/u);
});

test("inlineText escapes # to prevent issue auto-linking without corrupting bracket entities", () => {
  assert.equal(inlineText("AC #6"), "AC &#35;6");
  assert.equal(
    inlineText("[AC #6](https://example.com) *bold*"),
    "&#91;AC &#35;6&#93;(https://example.com) \\*bold\\*",
  );
  assert.equal(inlineText("<script>#1</script>"), "&lt;script>&#35;1&lt;/script>");
});

test("renderVerdictCommentIfRequested keeps sticky comment crisp and writes full marker-free report to artifact", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-separation-"));
  const headSha = "a1b2c3d4e5f6789012345678901234567890abcd";
  const commentOutFile = path.join(tmp, "pr-verdict-comment.md");
  const artifactOutFile = path.join(tmp, "pr-verdict-artifact.md");
  try {
    const reduced: ReducedPipelineVerdicts = {
      ...BASE_REDUCED,
      pipelineOutcome: "pass",
      specStatus: "hold",
      codeFindingsCount: 2,
      advisoryReasons: ["AC #6 remained partial (advisory: does not block)"],
      judgeProvenance: {
        catalogSha: "1111111222222222222222222222222222222222",
        resolvedModelId: "claude-opus-4-6",
        rubricHash: "abcdef1234567890abcdef1234567890abcdef12",
      },
      findingsSummary: [
        {
          lane: "code",
          severity: "high",
          path: "src/auth.ts",
          line: 42,
          message: "Check AC #6 guard",
          action: "Enforce token check",
        },
        {
          lane: "code",
          severity: "info",
          path: "src/notes.ts",
          line: 10,
          message: "Consider simplifying helper for AC #7",
          action: "Inline small wrapper",
        },
      ],
    };

    const commentContext = {
      highRiskFiles: [".github/workflows/deploy.yml"],
      overlapFindings: { matches: [{ prNumber: 88, overlappingFiles: ["src/auth.ts"] }] },
      partitionCount: "2",
      coverageMode: "full",
      riskTier: "high",
      riskScore: "80",
    };
    renderVerdictCommentIfRequested(
      { commentOutFile, artifactOutFile, commentContext },
      reduced,
      headSha,
    );

    const comment = readFileSync(commentOutFile, "utf8");
    const artifact = readFileSync(artifactOutFile, "utf8");

    assert.match(comment, /^<!-- automation-review-pull-request -->/u);
    assert.match(comment, /<!-- automation-review-pull-request:v1 /u);
    assert.match(comment, /### Pull Request Review Passed \(Spec Hold\) \(`a1b2c3d`\)/u);
    assert.match(comment, /AC &#35;6 remained partial/u);
    assert.match(comment, /- \[high\] src\/auth\.ts:42 Check AC &#35;6 guard/u);
    assert.doesNotMatch(comment, /Consider simplifying helper/u);
    assert.doesNotMatch(comment, /High-risk file:/u);
    assert.doesNotMatch(comment, /Overlap with PR #88/u);
    assert.match(
      comment,
      /Full report in the `pr-review-verdict` PR artifact \(1 more finding\(s\), 1 high-risk file\(s\), 1 overlap\(s\)\)\./u,
    );

    assert.equal(artifact.includes("<!--"), false);
    assert.equal(artifact.includes("automation-review-pull-request"), false);
    assert.match(artifact, /^## Pull Request Review Passed \(Spec Hold\) \(`a1b2c3d`\)/u);
    assert.match(artifact, /### Judge Provenance/u);
    assert.match(artifact, /- Model: `claude-opus-4-6`/u);
    assert.match(artifact, /### High-Risk Files/u);
    assert.match(artifact, /- \.github\/workflows\/deploy\.yml/u);
    assert.match(artifact, /### Open PR Overlaps/u);
    assert.match(artifact, /- Overlap with PR #88: src\/auth\.ts/u);
    assert.match(artifact, /### Findings/u);
    assert.match(
      artifact,
      /- \[info\] src\/notes\.ts:10 Consider simplifying helper for AC &#35;7/u,
    );

    const cleanCommentFile = path.join(tmp, "clean-comment.md");
    const cleanArtifactFile = path.join(tmp, "clean-artifact.md");
    renderVerdictCommentIfRequested(
      {
        commentOutFile: cleanCommentFile,
        artifactOutFile: cleanArtifactFile,
        commentContext: {
          highRiskFiles: [],
          overlapFindings: {},
          partitionCount: "1",
          coverageMode: "full",
          riskTier: "low",
          riskScore: "5",
        },
      },
      BASE_REDUCED,
      headSha,
    );
    const cleanComment = readFileSync(cleanCommentFile, "utf8");
    const cleanArtifact = readFileSync(cleanArtifactFile, "utf8");
    assert.match(cleanComment, /### Pull Request Review Passed \(`a1b2c3d`\)/u);
    assert.doesNotMatch(cleanComment, /<details/u);
    assert.equal(cleanArtifact.includes("<!--"), false);

    const disabledCommentFile = path.join(tmp, "disabled-comment.md");
    const disabledArtifactFile = path.join(tmp, "disabled-artifact.md");
    await withEnv({ GH_ARTIFACTS_DISABLED: "true" }, () => {
      renderVerdictCommentIfRequested(
        {
          commentOutFile: disabledCommentFile,
          artifactOutFile: disabledArtifactFile,
          commentContext,
        },
        reduced,
        headSha,
      );
    });
    const disabledComment = readFileSync(disabledCommentFile, "utf8");
    assert.equal(existsSync(disabledArtifactFile), false);
    assert.doesNotMatch(disabledComment, /Full report in the `pr-review-verdict` PR artifact/u);
    assert.match(disabledComment, /- High-risk file: \.github\/workflows\/deploy\.yml/u);
    assert.match(disabledComment, /- Overlap with PR #88: src\/auth\.ts/u);
    assert.match(
      disabledComment,
      /- \[info\] src\/notes\.ts:10 Consider simplifying helper for AC &#35;7/u,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the sticky comment lists each warning and counts the ones past the limit", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-warnings-"));
  const commentOutFile = path.join(tmp, "comment.md");
  const render = (count: number): string => {
    renderVerdictCommentIfRequested(
      { commentOutFile, artifactOutFile: path.join(tmp, "artifact.md") },
      {
        ...BASE_REDUCED,
        codeFindingsCount: count,
        findingsSummary: Array.from({ length: count }, (_, index) => ({
          lane: "code",
          severity: "warning",
          path: "src/notes.ts",
          line: index + 1,
          message: "Unused helper",
          action: "Remove it",
        })),
      },
      "a1b2c3d4e5f6789012345678901234567890abcd",
    );
    return readFileSync(commentOutFile, "utf8");
  };
  try {
    const one = render(1);
    assert.match(one, /- \[warning\] src\/notes\.ts:1 Unused helper; \*Fix:\* Remove it/u);
    assert.doesNotMatch(one, /more finding\(s\)/u);

    const many = render(12);
    assert.equal(many.match(/- \[warning\]/gu)?.length, 10);
    assert.match(many, /\(2 more finding\(s\)\)/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the verdict names each file that no reviewer was shown in full", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-unseen-"));
  const commentOutFile = path.join(tmp, "comment.md");
  const artifactOutFile = path.join(tmp, "artifact.md");
  const unseenFiles = Array.from({ length: 12 }, (_, index) => ({
    filename: `vendor/lib${index}.js`,
    reason: "generated and media files are left out",
  }));
  const namedIn = (file: string): number =>
    readFileSync(file, "utf8").match(
      /- Not shown to a reviewer in full: vendor\/lib\d+\.js \(generated and media files are left out\)/gu,
    )?.length ?? 0;
  const render = (unseen_files: unknown, output: Readonly<Record<string, string>>): void => {
    renderVerdictCommentIfRequested(
      { commentOutFile, ...output, partitionSummary: { unseen_files } },
      BASE_REDUCED,
      "",
    );
  };
  try {
    render(unseenFiles, { artifactOutFile });
    assert.equal(namedIn(commentOutFile), 10);
    assert.match(readFileSync(commentOutFile, "utf8"), /\(2 more file\(s\) not shown in full\)/u);
    assert.equal(namedIn(artifactOutFile), 12);

    render(unseenFiles, {});
    assert.equal(namedIn(commentOutFile), 12);

    render([], { artifactOutFile });
    assert.doesNotMatch(readFileSync(commentOutFile, "utf8"), /<details/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

async function commentsOnCleanPass(partitionSummary: object): Promise<readonly string[]> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-publish-"));
  const commentOutFile = path.join(tmp, "comment.md");
  const posted: string[] = [];
  const problems: string[] = [];
  try {
    const { outputs } = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      workspaceDir: tmp,
      payload: {
        ctxResult: "success",
        stage: "all",
        securitySensitive: false,
        specSkip: true,
        partitionSummary,
        commentOutFile,
        artifactOutFile: path.join(tmp, "artifact.md"),
      },
    });
    await publishPrVerdict({
      github: {
        paginate: async () => [],
        rest: {
          pulls: { get: async () => ({ data: { state: "open", assignees: [] } }) },
          issues: {
            listComments: {},
            createComment: async ({ body }: { body: string }) => posted.push(body),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        exportVariable: () => {},
        setOutput: () => {},
        info: () => {},
        setFailed: (message: string) => problems.push(message),
        warning: (message: string) => problems.push(message),
      },
      env: {
        REDUCED_JSON: outputs["result-json"],
        CTX_RESULT: "success",
        PR_NUMBER: "42",
        COMMENT_OUT: commentOutFile,
      },
    });
    assert.deepEqual(problems, []);
    return posted;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("a clean pass posts a comment only when a reviewer was not shown every file", async () => {
  const partitions = [{ id: "01", partitionId: "p01" }];
  const unseen_files = [{ filename: "vendor/a.js", reason: "it is marked" }];

  assert.deepEqual(await commentsOnCleanPass({ partitions, unseen_files: [] }), []);

  const [named, ...others] = await commentsOnCleanPass({ partitions, unseen_files });
  assert.match(named ?? "", /- Not shown to a reviewer in full: vendor\/a\.js \(it is marked\)/u);
  assert.deepEqual(others, []);

  const [unlisted] = await commentsOnCleanPass({ partitions });
  assert.match(unlisted ?? "", /has no list of the files that no reviewer was shown in full/u);
});

test("loadPrVerdictArtifacts matches p01-primary/p01-fallback spec-verify and merge-risk-classifier artifacts and enforcing spec-verify fails closed", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "pr-verdict-p01-"));
  const outDir = path.join(tmp, "out");
  const otelDir = path.join(tmp, "otel");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(otelDir, { recursive: true });
  const headSha = "a1b2c3d4e5f6789012345678901234567890abcd";
  try {
    writeFileSync(
      path.join(outDir, "automation-structured-output-spec-verify-p01-primary-1.json"),
      JSON.stringify({
        head_sha: headSha,
        verdict: "pass",
        criteria_checked: [
          { criterion: "AC1", status: "pass", proof_command: "true", exit_code: 0, evidence: "ok" },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-spec-verify-p01-fallback-1.json"),
      JSON.stringify({
        head_sha: headSha,
        verdict: "fail",
        criteria_checked: [
          {
            criterion: "AC1",
            status: "fail",
            proof_command: "false",
            exit_code: 1,
            evidence: "failed",
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-merge-risk-classifier-p01-fallback-1.json"),
      JSON.stringify({ head_sha: headSha, verdict: "flag", confidence: 0.9, rationale: "flagged" }),
      "utf8",
    );

    const loaded = loadPrVerdictArtifacts({
      partitions: [{ id: "01", partitionId: "p01" }],
      outputsDir: outDir,
      otelDir,
      runAttempt: "1",
    });
    assert.equal(loaded.specArtifactData?.verdict, "fail", "fallback leg must win over primary");
    assert.deepEqual(
      (loaded.classifierArtifactData as { verdict?: string } | null)?.verdict,
      "flag",
    );

    const basePassPartition = {
      p01: {
        leg: "p01-primary",
        data: {
          head_sha: headSha,
          partition_id: "p01",
          coverage_mode: "full" as const,
          verdict: "pass",
          findings: [],
        },
      },
    };
    const reduced = reducePrPipelineVerdicts({
      headSha,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: true,
      specEnabled: true,
      specMode: "enforcing",
      specSkip: false,
      specResult: "success",
      partitions: [{ id: "01", partitionId: "p01" }],
      expectedCoverageMode: "full",
      codeVerdictsByPartition: basePassPartition,
      securityVerdictsByPartition: basePassPartition,
      specArtifactData: loaded.specArtifactData,
      isSameRepo: true,
      degradation: {
        specLegOutcomes: [
          { leg: "p01-primary", result: "failure", failureClass: "rate-limit", handoff: true },
          { leg: "p01-fallback", result: "success", failureClass: "", handoff: false },
        ],
      },
    });
    assert.equal(reduced.specStatus, "fail");
    assert.equal(reduced.pipelineOutcome, "fail");
    assert.equal(reduced.verifyHold, true);

    const missingAfterSuccess = reducePrPipelineVerdicts({
      headSha,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: true,
      specEnabled: true,
      specMode: "enforcing",
      specSkip: false,
      specResult: "success",
      partitions: [{ id: "01", partitionId: "p01" }],
      expectedCoverageMode: "full",
      codeVerdictsByPartition: basePassPartition,
      securityVerdictsByPartition: basePassPartition,
      specArtifactData: null,
      isSameRepo: true,
      degradation: {
        specLegOutcomes: [
          { leg: "p01-primary", result: "failure", failureClass: "rate-limit", handoff: true },
          { leg: "p01-fallback", result: "success", failureClass: "", handoff: false },
        ],
      },
    });
    assert.equal(
      missingAfterSuccess.specStatus,
      "hold",
      "missing artifact after a succeeding leg must hold, not degrade to skip",
    );
    assert.equal(missingAfterSuccess.verifyHold, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
