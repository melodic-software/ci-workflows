import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { main, parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import { getPrimaryTier, loadFailoverPolicy, PolicyValidationError } from "./policy.ts";
import { PublicRepositoryOverrideError } from "./repository-routing.ts";
import { REPOSITORY_ROUTING_STRATEGIES } from "./types.ts";

const DEFAULT_POLICY = loadFailoverPolicy();
const UTC_NOW = new Date("2026-12-25T12:00:00Z");
const SECRET_PRIVATE_REPO = "melodic-software/private-override-target";
const SECRET_OVERRIDE_REASON = "Confidential routing rationale sentinel";
const ORG_TOKEN_SENTINEL = "test-org-only-token-sentinel";
const REPO_OVERRIDE_TOKEN_SENTINEL = "test-repo-override-token-sentinel";
const CANARY_TOKEN_SENTINEL = "test-canary-single-repo-token-sentinel";

function writeTempPolicy(
  dir: string,
  overrides: readonly Record<string, unknown>[],
  filename = "runner-tiers.json",
): { readonly policyPath: string; readonly sha256: string } {
  const policyPath = path.join(dir, filename);
  const raw = `${JSON.stringify({ ...DEFAULT_POLICY, repositoryOverrides: overrides }, null, 2)}\n`;
  fs.writeFileSync(policyPath, raw, "utf8");
  const sha256 = crypto.createHash("sha256").update(Buffer.from(raw, "utf8")).digest("hex");
  return { policyPath, sha256 };
}

function writeEventFile(dir: string, payload: unknown, filename = "event.json"): string {
  const eventPath = path.join(dir, filename);
  fs.writeFileSync(eventPath, JSON.stringify(payload), "utf8");
  return eventPath;
}

function makeHealthyPrimaryMeter() {
  return {
    async readPrimaryBilling() {
      return {
        ok: true as const,
        summary: {
          privateSpendUsd: 90,
          privateNetOverageUsd: 0,
          privateMinutes: 20_000,
          privateRowCount: 5,
          publicExcludedRowCount: 0,
          nonActionsExcludedRowCount: 0,
          utilizationPercent: 30,
          remainingBudgetUsd: 210,
          projected30DaySpendUsd: 112.5,
          elapsedDaysInMonth: 24,
          spendByRepository: {},
          datedSpend: [],
          unresolvedRepositories: [],
          isSimulated: false,
        },
      };
    },
  };
}

function makeHealthyOverflowMeter() {
  return {
    adapterId: "ubicloud-invoice" as const,
    async readOverflowBilling() {
      return { ok: true as const, configured: true, spendUsd: 8.5, source: "ubicloud" };
    },
  };
}

describe("policy-path and repo-override-token CLI option parsing", () => {
  test("wires policy-path via options-json and env, rejects whitespace-only policy-path, and forbids repo-override-token in options-json", () => {
    const fromOptions = parseCliOptionsFromEnv({
      OPTIONS_JSON: JSON.stringify({
        "policy-path": "config/ci-budget/runner-tiers.json",
        "target-tier": "tier-1-overflow",
      }),
      REPO_OVERRIDE_TOKEN: REPO_OVERRIDE_TOKEN_SENTINEL,
    });
    assert.equal(fromOptions.policyPath, "config/ci-budget/runner-tiers.json");
    assert.equal(fromOptions.targetTierId, "tier-1-overflow");
    assert.equal(fromOptions.repoOverrideToken, REPO_OVERRIDE_TOKEN_SENTINEL);

    const envWins = parseCliOptionsFromEnv({
      POLICY_PATH: "override/runner-tiers.json",
      OPTIONS_JSON: JSON.stringify({ "policy-path": "ignored/runner-tiers.json" }),
    });
    assert.equal(envWins.policyPath, "override/runner-tiers.json");

    assert.throws(
      () => parseCliOptionsFromEnv({ POLICY_PATH: "   " }),
      (error: unknown) =>
        error instanceof PolicyValidationError && /non-empty file path/u.test(error.message),
    );
    assert.throws(
      () => parseCliOptionsFromEnv({ OPTIONS_JSON: JSON.stringify({ "policy-path": "  " }) }),
      (error: unknown) =>
        error instanceof PolicyValidationError && /non-empty file path/u.test(error.message),
    );
    assert.throws(
      () => parseCliOptionsFromEnv({ OPTIONS_JSON: JSON.stringify({ "policy-path": "" }) }),
      (error: unknown) =>
        error instanceof PolicyValidationError && /non-empty file path/u.test(error.message),
    );
    assert.throws(
      () => parseCliOptionsFromEnv({ OPTIONS_JSON: JSON.stringify({ "policy-path": null }) }),
      (error: unknown) =>
        error instanceof PolicyValidationError && /non-empty file path/u.test(error.message),
    );
    assert.throws(
      () =>
        parseCliOptionsFromEnv({
          OPTIONS_JSON: JSON.stringify({ "repo-override-token": REPO_OVERRIDE_TOKEN_SENTINEL }),
        }),
      /Secret input "repo-override-token" must be passed as a dedicated input/u,
    );
  });
});

function respondFromVarMap(vars: ReadonlyMap<string, string>, url: string): Response {
  const name = decodeURIComponent(url.split("/").at(-1) ?? "");
  const value = vars.get(name);
  if (value === undefined) {
    return new Response(null, { status: 404 });
  }
  return new Response(JSON.stringify({ value, updated_at: "2026-12-20T00:00:00Z" }), {
    status: 200,
  });
}

function handleRepoOverrideRequest(
  repoVars: Map<string, string>,
  method: string,
  url: string,
  init: RequestInit | undefined,
): Response {
  if (method === "GET") {
    return respondFromVarMap(repoVars, url);
  }
  if (method === "POST" || method === "PATCH") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { name: string; value: string };
    repoVars.set(body.name, body.value);
    return new Response(null, { status: 204 });
  }
  return new Response("unexpected method", { status: 405 });
}

describe("least-privilege repo-override-token routing", () => {
  test("uses repo-override-token exclusively for /repos/ override calls and never leaks either token", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-override-token-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const { policyPath, sha256 } = writeTempPolicy(tempDir, [
      {
        repository: SECRET_PRIVATE_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Route high-volume repo to overflow",
      },
    ]);
    const eventPath = writeEventFile(tempDir, { repository: { visibility: "private" } });

    const requests: Array<{ method: string; url: string; auth: string }> = [];
    const primaryTargets = getPrimaryTier(DEFAULT_POLICY).roleTargets;
    const orgVars = new Map<string, string>([
      ["CI_BUDGET_ACTIVE_TIER", "tier-0-ghec"],
      ["RUNNER_ROLE_LIGHT", primaryTargets.RUNNER_ROLE_LIGHT],
      ["RUNNER_ROLE_BUILD", primaryTargets.RUNNER_ROLE_BUILD],
      ["RUNNER_ROLE_AGENT", primaryTargets.RUNNER_ROLE_AGENT],
    ]);
    const repoVars = new Map<string, string>();

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      requests.push({ method, url, auth });

      if (url.includes("/orgs/melodic-software/actions/variables/")) {
        return respondFromVarMap(orgVars, url);
      }
      if (url.includes("/repos/melodic-software/private-override-target/actions/variables")) {
        return handleRepoOverrideRequest(repoVars, method, url, init);
      }
      return new Response("unexpected endpoint", { status: 500 });
    };

    const options = parseCliOptionsFromEnv({
      DRY_RUN: "false",
      ORGANIZATION_NAME: "melodic-software",
      FAILOVER_TOKEN: ORG_TOKEN_SENTINEL,
      REPO_OVERRIDE_TOKEN: REPO_OVERRIDE_TOKEN_SENTINEL,
      OPTIONS_JSON: JSON.stringify({ "policy-path": policyPath }),
      GITHUB_REPOSITORY: "melodic-software/github-iac",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_API_URL: "https://api.example.test",
      UTC_NOW: UTC_NOW.toISOString(),
    });

    const sut = await runFailoverCli(options, {
      fetchImpl,
      primaryMeter: makeHealthyPrimaryMeter(),
      overflowMeter: makeHealthyOverflowMeter(),
    });

    assert.equal(sut.exitCode, 0);
    assert.equal(sut.repositoryOverrideDecisions?.length, 1);
    assert.equal(sut.repositoryOverrideDecisions?.[0]?.nextTierId, "tier-1-overflow");
    assert.equal(sut.repositoryOverrideDecisions?.[0]?.appliedPatchCount, 3);
    assert.equal(repoVars.get("CI_BUDGET_ACTIVE_TIER"), "tier-1-overflow");

    const orgRequests = requests.filter((req) => req.url.includes("/orgs/"));
    const repoRequests = requests.filter((req) => req.url.includes("/repos/"));
    assert.ok(orgRequests.length > 0, "expected org variable requests");
    assert.ok(repoRequests.length > 0, "expected repo override variable requests");
    for (const req of orgRequests) {
      assert.equal(req.auth, `Bearer ${ORG_TOKEN_SENTINEL}`);
    }
    for (const req of repoRequests) {
      assert.equal(req.auth, `Bearer ${REPO_OVERRIDE_TOKEN_SENTINEL}`);
    }

    assert.equal(sut.policyProvenance.source, "external");
    assert.equal(sut.policyProvenance.policyPath, policyPath);
    assert.equal(sut.policyProvenance.sha256, sha256);
    assert.match(sut.summaryMarkdown, new RegExp(`sha256:${sha256}`, "u"));
    assert.match(sut.summaryMarkdown, /`external`/u);
    assert.match(sut.outputsText, /^policy-source=external$/mu);
    assert.match(sut.outputsText, new RegExp(`^policy-sha256=${sha256}$`, "mu"));

    assert.equal(sut.summaryMarkdown.includes(ORG_TOKEN_SENTINEL), false);
    assert.equal(sut.summaryMarkdown.includes(REPO_OVERRIDE_TOKEN_SENTINEL), false);
    assert.equal(sut.outputsText.includes(ORG_TOKEN_SENTINEL), false);
    assert.equal(sut.outputsText.includes(REPO_OVERRIDE_TOKEN_SENTINEL), false);
  });

  test("fails closed with actionable error when repo-override-token is missing in org mode with overrides", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-missing-override-token-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const { policyPath } = writeTempPolicy(tempDir, [
      {
        repository: SECRET_PRIVATE_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Overflow spillover",
      },
    ]);
    const eventPath = writeEventFile(tempDir, { repository: { visibility: "private" } });
    const repoUrlsCalled: string[] = [];

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/repos/")) {
        repoUrlsCalled.push(url);
      }
      if (url.includes("/orgs/melodic-software/actions/variables/CI_BUDGET_ACTIVE_TIER")) {
        return new Response(
          JSON.stringify({ value: "tier-0-ghec", updated_at: "2026-12-20T00:00:00Z" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ value: "ubuntu-24.04-arm", updated_at: "2026-12-20T00:00:00Z" }),
        { status: 200 },
      );
    };

    for (const dryRunValue of ["false", "true"]) {
      const options = parseCliOptionsFromEnv({
        DRY_RUN: dryRunValue,
        ORGANIZATION_NAME: "melodic-software",
        FAILOVER_TOKEN: ORG_TOKEN_SENTINEL,
        POLICY_PATH: policyPath,
        GITHUB_REPOSITORY: "melodic-software/github-iac",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_API_URL: "https://api.example.test",
        UTC_NOW: UTC_NOW.toISOString(),
      });

      const sut = await runFailoverCli(options, {
        fetchImpl,
        primaryMeter: makeHealthyPrimaryMeter(),
        overflowMeter: makeHealthyOverflowMeter(),
      });

      assert.equal(sut.exitCode, 1, `expected fail-closed exitCode=1 for DRY_RUN=${dryRunValue}`);
      assert.deepEqual(repoUrlsCalled, [], "must never hit /repos/ with an org-only token");
      assert.equal(sut.repositoryOverrideDecisions?.length, 1);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.failClosed, true);
      assert.match(
        sut.repositoryOverrideDecisions?.[0]?.errorMessage ?? "",
        /Missing least-privilege repo-override-token \(REPO_OVERRIDE_TOKEN\)/u,
      );
      assert.equal(sut.summaryMarkdown.includes(ORG_TOKEN_SENTINEL), false);
      assert.equal(sut.outputsText.includes(ORG_TOKEN_SENTINEL), false);
    }
  });

  test("single-repo canary mode continues using token without requiring repo-override-token", async () => {
    const authHeaders: string[] = [];
    const repoVars = new Map<string, string>();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      authHeaders.push(new Headers(init?.headers).get("authorization") ?? "");
      assert.match(url, /\/repos\/melodic-software\/ci-canary\/actions\/variables/u);
      if (method === "GET") {
        const name = decodeURIComponent(url.split("/").at(-1) ?? "");
        const value = repoVars.get(name);
        return value === undefined
          ? new Response(null, { status: 404 })
          : new Response(JSON.stringify({ value, updated_at: "2026-12-20T00:00:00Z" }), {
              status: 200,
            });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { name: string; value: string };
      repoVars.set(body.name, body.value);
      return new Response(null, { status: 204 });
    };

    const options = parseCliOptionsFromEnv({
      DRY_RUN: "false",
      ORGANIZATION_NAME: "melodic-software",
      TARGET_REPO: "ci-canary",
      SIMULATED_SPEND: "260",
      SIMULATED_OVERFLOW_SPEND: "10",
      FAILOVER_TOKEN: CANARY_TOKEN_SENTINEL,
      GITHUB_API_URL: "https://api.example.test",
      UTC_NOW: UTC_NOW.toISOString(),
    });

    const sut = await runFailoverCli(options, { fetchImpl });

    assert.equal(sut.exitCode, 0);
    assert.equal(sut.decision.nextTierId, "tier-1-overflow");
    assert.equal(sut.appliedPatchCount, 3);
    assert.ok(authHeaders.length > 0);
    for (const auth of authHeaders) {
      assert.equal(auth, `Bearer ${CANARY_TOKEN_SENTINEL}`);
    }
    assert.equal(sut.summaryMarkdown.includes(CANARY_TOKEN_SENTINEL), false);
  });
});

describe("public-repo repositoryOverrides leak guard", () => {
  test("refuses repositoryOverrides across all public and unverified caller visibility signals before any I/O", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-public-guard-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const { policyPath } = writeTempPolicy(tempDir, [
      {
        repository: SECRET_PRIVATE_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: SECRET_OVERRIDE_REASON,
      },
    ]);
    const publicVisibilityEvent = writeEventFile(
      tempDir,
      { repository: { visibility: "public" } },
      "public-visibility.json",
    );
    const publicPrivateFlagEvent = writeEventFile(
      tempDir,
      { repository: { private: false } },
      "public-private-flag.json",
    );
    const corruptEvent = path.join(tempDir, "corrupt-event.json");
    fs.writeFileSync(corruptEvent, "{corrupt", "utf8");

    const rejectedEnvs: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
      ["REPOSITORY_VISIBILITY=public", { REPOSITORY_VISIBILITY: "public" }],
      [
        "GITHUB_EVENT_PATH repository.visibility=public",
        { GITHUB_EVENT_PATH: publicVisibilityEvent },
      ],
      ["GITHUB_EVENT_PATH repository.private=false", { GITHUB_EVENT_PATH: publicPrivateFlagEvent }],
      [
        "spoofed REPOSITORY_VISIBILITY=private over public event",
        { GITHUB_EVENT_PATH: publicVisibilityEvent, REPOSITORY_VISIBILITY: "private" },
      ],
      [
        "GITHUB_REPOSITORY public in REPO_VISIBILITY_JSON",
        {
          GITHUB_REPOSITORY: "melodic-software/ci-workflows",
          REPO_VISIBILITY_JSON: JSON.stringify({ "melodic-software/ci-workflows": "public" }),
        },
      ],
      [
        "unverified GITHUB_REPOSITORY without visibility",
        { GITHUB_REPOSITORY: "melodic-software/unknown-repo" },
      ],
      [
        "unreadable GITHUB_EVENT_PATH even with REPOSITORY_VISIBILITY=private",
        { GITHUB_EVENT_PATH: corruptEvent, REPOSITORY_VISIBILITY: "private" },
      ],
      ["GITHUB_ACTIONS=true without visibility", { GITHUB_ACTIONS: "true" }],
    ];

    let meterCalled = 0;
    const guardDeps = {
      primaryMeter: {
        async readPrimaryBilling() {
          meterCalled += 1;
          return makeHealthyPrimaryMeter().readPrimaryBilling();
        },
      },
    };

    for (const [label, extraEnv] of rejectedEnvs) {
      const options = parseCliOptionsFromEnv({
        DRY_RUN: "true",
        POLICY_PATH: policyPath,
        UTC_NOW: UTC_NOW.toISOString(),
        ...extraEnv,
      });

      await assert.rejects(
        () => runFailoverCli(options, guardDeps),
        (error: unknown) => {
          assert.ok(
            error instanceof PublicRepositoryOverrideError,
            `${label}: expected PublicRepositoryOverrideError, got ${String(error)}`,
          );
          assert.equal(
            error.message.includes(SECRET_PRIVATE_REPO),
            false,
            `${label}: error must not leak override repository name`,
          );
          assert.equal(
            error.message.includes(SECRET_OVERRIDE_REASON),
            false,
            `${label}: error must not leak override reason`,
          );
          return true;
        },
      );
    }

    assert.equal(meterCalled, 0, "meters must never run when public-repo guard rejects");
  });

  test("public caller rejects duplicate overrides and malformed JSON without leaking private repo names", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-public-invalid-policy-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const duplicatePolicyPath = path.join(tempDir, "duplicate.json");
    fs.writeFileSync(
      duplicatePolicyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: SECRET_PRIVATE_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: SECRET_OVERRIDE_REASON,
          },
          {
            repository: SECRET_PRIVATE_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: SECRET_OVERRIDE_REASON,
          },
        ],
      }),
      "utf8",
    );

    const malformedPolicyPath = path.join(tempDir, "malformed.json");
    fs.writeFileSync(
      malformedPolicyPath,
      `{"repositoryOverrides":[{"repository":"${SECRET_PRIVATE_REPO}"`,
      "utf8",
    );

    const publicEvent = writeEventFile(
      tempDir,
      { repository: { visibility: "public" } },
      "public.json",
    );

    await assert.rejects(
      () =>
        runFailoverCli(
          parseCliOptionsFromEnv({
            DRY_RUN: "true",
            POLICY_PATH: duplicatePolicyPath,
            GITHUB_EVENT_PATH: publicEvent,
            UTC_NOW: UTC_NOW.toISOString(),
          }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof PublicRepositoryOverrideError);
        assert.equal(error.message.includes(SECRET_PRIVATE_REPO), false);
        assert.equal(error.message.includes(SECRET_OVERRIDE_REASON), false);
        return true;
      },
    );

    await assert.rejects(
      () =>
        runFailoverCli(
          parseCliOptionsFromEnv({
            DRY_RUN: "true",
            POLICY_PATH: malformedPolicyPath,
            GITHUB_EVENT_PATH: publicEvent,
            UTC_NOW: UTC_NOW.toISOString(),
          }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof PolicyValidationError);
        assert.equal(error.message.includes(SECRET_PRIVATE_REPO), false);
        return true;
      },
    );
  });

  test("allows empty repositoryOverrides in public repos and non-empty overrides in internal repos", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-visibility-allow-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const publicEvent = writeEventFile(
      tempDir,
      { repository: { visibility: "public" } },
      "public.json",
    );
    const publicResult = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "true",
        SIMULATED_SPEND: "50",
        GITHUB_REPOSITORY: "melodic-software/ci-workflows",
        GITHUB_EVENT_PATH: publicEvent,
        UTC_NOW: UTC_NOW.toISOString(),
      }),
    );
    assert.equal(publicResult.exitCode, 0);
    assert.equal(publicResult.policyProvenance.source, "default");

    const { policyPath } = writeTempPolicy(tempDir, [
      {
        repository: SECRET_PRIVATE_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PIN_TIER,
        tierId: "tier-0-ghec",
        reason: "Internal repo test",
      },
    ]);
    const internalEvent = writeEventFile(
      tempDir,
      { repository: { visibility: "internal" } },
      "internal.json",
    );
    const internalResult = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "true",
        ORGANIZATION_NAME: "melodic-software",
        POLICY_PATH: policyPath,
        GITHUB_REPOSITORY: "melodic-software/internal-ops",
        GITHUB_EVENT_PATH: internalEvent,
        UTC_NOW: UTC_NOW.toISOString(),
      }),
      {
        variableStore: {
          scope: "organization",
          targetLabel: "melodic-software",
          async readRunnerState() {
            return {
              activeTierId: "tier-0-ghec",
              roleValues: getPrimaryTier(DEFAULT_POLICY).roleTargets,
            };
          },
          async applySpilloverPatches() {
            return 0;
          },
        },
        createRepoVariableStore: () => ({
          scope: "repository",
          targetLabel: SECRET_PRIVATE_REPO,
          async readRunnerState() {
            return {
              activeTierId: "tier-0-ghec",
              roleValues: getPrimaryTier(DEFAULT_POLICY).roleTargets,
            };
          },
          async applySpilloverPatches() {
            return 0;
          },
        }),
        primaryMeter: makeHealthyPrimaryMeter(),
      },
    );
    assert.equal(internalResult.exitCode, 0);
    assert.equal(internalResult.repositoryOverrideDecisions?.[0]?.failClosed, false);
  });

  test("main writes external policy provenance and SHA-256 into GITHUB_STEP_SUMMARY and GITHUB_OUTPUT", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-main-provenance-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const { policyPath, sha256 } = writeTempPolicy(tempDir, []);
    const outputFile = path.join(tempDir, "github-output");
    const summaryFile = path.join(tempDir, "github-summary");
    fs.writeFileSync(outputFile, "", "utf8");
    fs.writeFileSync(summaryFile, "", "utf8");

    const exitCode = await main({
      DRY_RUN: "true",
      SIMULATED_SPEND: "120",
      OPTIONS_JSON: JSON.stringify({ "policy-path": policyPath }),
      UTC_NOW: UTC_NOW.toISOString(),
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(exitCode, 0);
    const outputText = fs.readFileSync(outputFile, "utf8");
    const summaryText = fs.readFileSync(summaryFile, "utf8");
    assert.match(outputText, /^policy-source=external$/mu);
    assert.match(outputText, new RegExp(`^policy-sha256=${sha256}$`, "mu"));
    assert.match(summaryText, /^- \*\*Policy\*\*: `external`/mu);
    assert.match(summaryText, new RegExp(`sha256:${sha256}`, "u"));

    const decisionLine = outputText.split("\n").find((line) => line.startsWith("decision-json="));
    assert.ok(decisionLine !== undefined);
    const parsedDecision = JSON.parse(decisionLine.slice("decision-json=".length)) as {
      policyProvenance?: { source: string; policyPath: string; sha256: string };
    };
    assert.deepEqual(parsedDecision.policyProvenance, { source: "external", policyPath, sha256 });
  });
});
