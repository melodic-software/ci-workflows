import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  CODEX,
  HEAD_SHA,
  LIMIT,
  pagedResponse,
  reduceVerdicts,
  verdictPayload,
  WAIT_PAYLOAD,
} from "./codex-test-helpers.ts";
import { handleAwaitCodexFallback } from "./commands/codex-fallback-wait.ts";

const CLEAN = {
  commit_sha: HEAD_SHA,
  has_any_findings: false,
  has_unresolved_findings: false,
  status: "completed",
};
const SUMMARY = {
  id: 1,
  user: CODEX,
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: CLEAN,
    security_review: CLEAN,
  })} -->`,
};
const FINDING = {
  user: CODEX,
  original_commit_id: HEAD_SHA,
  commit_id: HEAD_SHA,
  body: "<!-- codex-security-review-finding:v1 -->\n\n### \u{1F6E1}\uFE0F Codex Security Review\n\nA finding.",
};

test("without a repository or a token the wait ends at once and says why", async () => {
  const wait = async (payload: Readonly<Record<string, unknown>>, token = "unused") => {
    const warnings: string[] = [];
    const ctx = { payload, token, warn: (message: string) => warnings.push(message) };
    const { outputs } = await handleAwaitCodexFallback(
      ctx as unknown as Parameters<typeof handleAwaitCodexFallback>[0],
    );
    assert.equal(warnings.length, 1);
    return outputs["wait-reason"];
  };
  const complete = { repository: "octo/repo", prNumber: 1, needCodeReview: true };
  assert.equal(await wait({ ...complete, repository: "octo" }), "missing-github-context");
  assert.equal(await wait({ ...complete, prNumber: 1.5 }), "missing-github-context");
  assert.equal(await wait(complete, ""), "missing-github-context");
  assert.equal(await wait({ repository: "octo" }), "no-codex-fallback-needed");
  const disabled = { ...complete, prNumber: 0, codexProviderDisabled: true };
  assert.equal(await wait(disabled), "openai-provider-disabled");
});

interface World {
  readonly findings?: readonly (readonly object[])[];
  readonly failedReads?: number;
  readonly nextHost?: string;
  readonly payload?: object;
  readonly ownReview?: boolean;
}

async function runReview(t: TestContext, world: World) {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-security-finding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payloadFile = path.join(dir, "payload.json");
  writeFileSync(
    payloadFile,
    JSON.stringify({
      ...WAIT_PAYLOAD,
      ...verdictPayload(dir),
      securitySensitive: true,
      structuredOutputsDir: dir,
      ...world.payload,
    }),
  );
  if (world.ownReview) {
    writeFileSync(
      path.join(dir, "automation-structured-output-security-review-p01-primary-1.json"),
      JSON.stringify({
        partition_id: "p01",
        head_sha: HEAD_SHA,
        coverage_mode: "full",
        files_reviewed: [],
        verdict: "pass",
        findings: [],
      }),
    );
  }
  const pages = world.findings ?? [[]];
  let reads = 0;
  const fetchImpl = async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname !== "/repos/octo/repo/pulls/1/comments") {
      return Response.json(pathname.endsWith("/comments") ? [SUMMARY] : []);
    }
    reads += 1;
    return pagedResponse(url, pages, {
      nextHost: world.nextHost,
      status: reads > (world.failedReads ?? 0) ? 200 : 500,
    });
  };
  const warnings: string[] = [];
  const ctx = {
    payloadFile,
    token: "unused",
    fetchImpl,
    sleep: async () => undefined,
    warn: (message: string) => warnings.push(message),
  } as unknown as Parameters<typeof handleAwaitCodexFallback>[0];
  await handleAwaitCodexFallback(ctx);
  const result = reduceVerdicts(ctx);
  return {
    reads,
    warnings,
    code: result.codeVerdict,
    security: result.securityVerdict,
    outcome: result.pipelineOutcome,
    codeCount: result.codeFindingsCount,
  };
}

for (const [name, world] of [
  ["Codex made a security finding on this commit", { findings: [[FINDING]] }],
  ["the finding is on a later page", { findings: [[{}], [{}], [FINDING]] }],
  ["the comments can't be read", { failedReads: 2 }],
  [
    "the next page of comments is on another host",
    { findings: [[], []], nextHost: "https://example.test" },
  ],
  ["there are more comments than are read", { findings: Array.from({ length: 51 }, () => []) }],
] as const) {
  test(`a sensitive change is on hold after a limit stop when ${name}`, async (t) => {
    const run = await runReview(t, world);
    assert.deepEqual([run.code, run.security, run.outcome], ["pass", "hold", "hold"]);
    assert.equal(run.codeCount, 0);
    assert.equal(
      run.warnings.length,
      name.startsWith("Codex") || name.startsWith("the finding") ? 0 : 1,
    );
  });
}

for (const [name, finding] of [
  ["no finding", undefined],
  ["a finding on another commit", { ...FINDING, original_commit_id: "b".repeat(40) }],
  [
    "a code finding",
    {
      ...FINDING,
      body: FINDING.body.replace("security-review", "code-review"),
    },
  ],
  [
    "the marker from another account",
    { ...FINDING, user: { id: 5, login: "octocat", type: "User" } },
  ],
  ["the marker in a longer comment", { ...FINDING, body: `Note\n${FINDING.body}` }],
] as const) {
  test(`a sensitive change passes with a clean Codex review and ${name}`, async (t) => {
    const run = await runReview(t, { findings: [finding ? [finding] : []] });
    assert.deepEqual([run.code, run.security], ["pass", "pass"]);
    assert.deepEqual(run.warnings, []);
  });
}

test("review comments aren't read when no finding could change the result", async (t) => {
  for (const [payload, security] of [
    [{ securitySensitive: false }, "pass"],
    [{ runSecurityReview: false, securitySensitive: false }, "skip"],
  ] as const) {
    const run = await runReview(t, { findings: [[FINDING]], payload });
    assert.equal(run.reads, 0);
    assert.equal(run.security, security);
  }
});

test("a finding counts when Codex wasn't asked in this run", async (t) => {
  const run = await runReview(t, {
    findings: [[FINDING]],
    payload: {
      needCodeReview: false,
      needSecurityReview: false,
      codexProviderDisabled: true,
      openaiProviderDisabled: true,
    },
  });
  assert.equal(run.security, "hold");
});

test("a finding counts when the fallback run's output is missing", async (t) => {
  const payload = {
    needSecurityReview: false,
    securityLegOutcomes: [...LIMIT, { leg: "fallback", result: "success" }],
  };
  const held = await runReview(t, { findings: [[FINDING]], payload });
  assert.equal(held.security, "hold");
  const clean = await runReview(t, { payload });
  assert.equal(clean.security, "pass");
});

test("our own finished security review keeps its result", async (t) => {
  const run = await runReview(t, {
    findings: [[FINDING]],
    ownReview: true,
    payload: {
      needSecurityReview: false,
      securityLegOutcomes: [{ leg: "primary", result: "success" }],
    },
  });
  assert.equal(run.reads, 1);
  assert.equal(run.security, "pass");
});

test("a finding holds a sensitive change whose review is switched off, and no other change", async (t) => {
  for (const [securitySensitive, security] of [
    [true, "hold"],
    [false, "pass"],
  ] as const) {
    const run = await runReview(t, {
      findings: [[FINDING]],
      payload: {
        securitySensitive,
        securityClaudeDisabled: true,
        degradation: { isSameRepo: true, securityReviewDisabled: true },
      },
    });
    assert.equal(run.security, security);
  }
});

test("one failed read of the review comments is tried again", async (t) => {
  const run = await runReview(t, { failedReads: 1 });
  assert.equal(run.security, "pass");
  assert.equal(run.reads, 2);
});

test("the change counts as sensitive when the payload doesn't say", async (t) => {
  const run = await runReview(t, {
    findings: [[FINDING]],
    payload: { securitySensitive: undefined },
  });
  assert.equal(run.security, "hold");
});

test("an absent or non-boolean securityFindingOnHead fails closed on sensitive changes only", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-security-finding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commentsFile = path.join(dir, "comments.json");
  writeFileSync(commentsFile, JSON.stringify([SUMMARY]));
  const reduceDirect = (securitySensitive: boolean, codexFallback: Record<string, unknown>) => {
    const payloadFile = path.join(dir, "direct-payload.json");
    writeFileSync(
      payloadFile,
      JSON.stringify({
        ...verdictPayload(dir),
        securitySensitive,
        structuredOutputsDir: dir,
        codexFallback,
      }),
    );
    const ctx = {
      payloadFile,
    } as unknown as Parameters<typeof handleAwaitCodexFallback>[0];
    return reduceVerdicts(ctx);
  };

  for (const codexFallback of [
    {},
    { securityFindingOnHead: null },
    { securityFindingOnHead: "false" },
  ]) {
    const sensitive = reduceDirect(true, codexFallback);
    assert.deepEqual(
      [sensitive.codeVerdict, sensitive.securityVerdict, sensitive.pipelineOutcome],
      ["pass", "hold", "hold"],
    );
  }
  const ordinary = reduceDirect(false, {});
  assert.deepEqual(
    [ordinary.codeVerdict, ordinary.securityVerdict, ordinary.pipelineOutcome],
    ["pass", "pass", "pass"],
  );
});
