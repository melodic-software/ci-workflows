import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CAPABILITY_TIERS,
  ConfigValidationError,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
  EFFORT_ESCALATION,
  isClaudeModelIdentifier,
  isForbiddenHaikuModel,
  loadConfig,
  PROVIDER_TIER_ROUTING,
  Rejection,
  resolveClaudeCapabilityTier,
  resolveGrant,
  resolveTierForAdapter,
  validateAdapterModelCompatibility,
} from "./index.mjs";

const TIER1 = JSON.stringify({
  schemaVersion: 1,
  runner: { default: "ubuntu-24.04" },
  checks: { languages: ["shell", "markdown", "yaml"] },
  stages: {
    "code-review": { enabled: true },
    "security-review": { enabled: true },
  },
});

const TIER2 = JSON.stringify({
  schemaVersion: 1,
  runner: { default: "ubuntu-24.04", privateMicroMint: "ubuntu-slim" },
  checks: {
    languages: ["shell", "javascript", "python", "markdown", "yaml"],
    affectedTestCommand: "scripts/check-affected.sh",
    ratchets: {
      maxInlineRunLines: 25,
      maxParams: 5,
      bidiUnicode: "error",
      contextBudgetsKb: { "AGENTS.md": 8, prompts: 3, spokes: 5 },
    },
  },
  stages: {
    merge: { enabled: true },
    unblock: { enabled: true },
  },
  routing: {
    defaultAdapter: "claude",
    stages: {
      work: {
        adapter: "claude",
        model: "opus",
        effort: "high",
        maxTurns: 60,
        prompt: "packages/factory-core/src/slices/work/work-resolve.md",
        prePushSimplify: true,
      },
      "custom-lane": {
        adapter: "custom-command",
        command: ["codex", "exec", "--quiet"],
      },
    },
  },
  lanes: {
    "factory-pr-pipeline": {
      enabled: true,
      allowedEffects: ["read", "mutate-branch", "merge"],
      activities: {
        merge: {
          enabled: true,
          effect: "merge",
          grant: {
            contents: "write",
            "pull-requests": "write",
            issues: "write",
            actions: "read",
          },
        },
        "read-only-forbidden": {
          enabled: true,
          effect: "mutate-issue",
        },
      },
    },
    "disabled-lane": {
      enabled: false,
      allowedEffects: ["read"],
      activities: {
        ping: { enabled: true, effect: "read" },
      },
    },
  },
  conveyor: {
    conwip: {
      enabled: true,
      lowWater: 10,
      highWater: 25,
      bypassLabels: ["main-red"],
      findingsBufferThreshold: 4,
      scopeMemoryPaths: [".out-of-scope/", "SCOPE.md"],
    },
    dossier: { enabled: true, branchPrefix: "dossier/issue-" },
    postMergeSimplifyEvery: 15,
  },
  telemetry: { otel: true, stepSummary: true, sink: "jsonl-artifact" },
});

test("Tier 1 minimal config inherits org defaults cleanly including Wave 3.1 T25 CONWIP gate", () => {
  const cfg = loadConfig({ ".factory.json": TIER1 });
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.runner.default, "ubuntu-24.04");
  assert.equal(
    cfg.runner.privateMicroMint,
    DEFAULT_FACTORY_CONFIG.runner.privateMicroMint,
  );
  assert.equal(cfg.routing.defaultAdapter, "claude");
  assert.equal(cfg.stages["code-review"]?.enabled, true);
  assert.equal(cfg.stages.merge?.enabled, false);
  assert.equal(cfg.conveyor.conwip.enabled, false);
  assert.equal(cfg.conveyor.conwip.lowWater, 10);
  assert.equal(cfg.conveyor.conwip.highWater, 25);
  assert.equal(cfg.conveyor.conwip.findingsBufferThreshold, 3);
});

test("Tier 2/3 config supports Map file tables, slice prompts, and Wave 3.1 CONWIP opt-in", () => {
  const files = new Map([["config/factory.json", TIER2]]);
  const cfg = loadConfig(files, { configPath: "config/factory.json" });
  assert.equal(cfg.checks.affectedTestCommand, "scripts/check-affected.sh");
  assert.equal(cfg.routing.stages["custom-lane"]?.adapter, "custom-command");
  assert.deepEqual(cfg.routing.stages["custom-lane"]?.command, [
    "codex",
    "exec",
    "--quiet",
  ]);
  assert.equal(cfg.conveyor.dossier.enabled, true);
  assert.equal(cfg.conveyor.conwip.enabled, true);
  assert.equal(cfg.conveyor.conwip.findingsBufferThreshold, 4);

  const overrideCfg = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      routing: { stages: { work: { prompt: ".github/prompts/work.md" } } },
    }),
  });
  assert.equal(
    overrideCfg.routing.stages.work?.prompt,
    ".github/prompts/work.md",
  );
});

test("loadConfig fails closed on missing, invalid JSON, unknown keys, or bad schemaVersion", () => {
  assert.throws(() => loadConfig({}), ConfigValidationError);
  assert.throws(
    () => loadConfig({ ".factory.json": "{not json" }),
    ConfigValidationError,
  );
  assert.throws(
    () => loadConfig({ ".factory.json": JSON.stringify({ schemaVersion: 2 }) }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({ schemaVersion: 1, extra: true }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          conveyor: { conwip: { lowWater: 30, highWater: 10 } },
        }),
      }),
    ConfigValidationError,
  );
});

test("resolveGrant matches broker contract and rejects invalid/disabled lanes or escalated scopes", () => {
  const files = { ".factory.json": TIER2 };
  const result = resolveGrant(files, {
    lane: "factory-pr-pipeline",
    activity: "merge",
  });
  assert.equal(result.effect, "merge");
  assert.deepEqual(result.grant, {
    contents: "write",
    "pull-requests": "write",
    issues: "write",
    actions: "read",
  });

  assert.throws(
    () => resolveGrant(files, { lane: "nonexistent", activity: "merge" }),
    (error) => error instanceof Rejection && error.code === "undefined-lane",
  );
  assert.throws(
    () =>
      resolveGrant(files, {
        lane: "factory-pr-pipeline",
        activity: "nonexistent",
      }),
    (error) =>
      error instanceof Rejection && error.code === "undefined-activity",
  );
  assert.throws(
    () => resolveGrant(files, { lane: "disabled-lane", activity: "ping" }),
    (error) => error instanceof Rejection && error.code === "slot-disabled",
  );
  assert.throws(
    () =>
      resolveGrant(
        { ".factory.json": TIER1 },
        { lane: "factory-work", activity: "resolve-issue" },
      ),
    (error) => error instanceof Rejection && error.code === "slot-disabled",
  );
  assert.throws(
    () =>
      resolveGrant(files, {
        lane: "factory-pr-pipeline",
        activity: "read-only-forbidden",
      }),
    (error) => error instanceof Rejection && error.code === "forbidden-by-lane",
  );

  const escalated = JSON.stringify({
    schemaVersion: 1,
    stages: { checks: { enabled: true } },
    lanes: {
      "factory-checks": {
        enabled: true,
        allowedEffects: ["read"],
        activities: {
          "run-checks": {
            enabled: true,
            effect: "read",
            grant: {
              contents: "write",
              "pull-requests": "read",
              issues: "read",
            },
          },
        },
      },
    },
  });
  assert.throws(
    () =>
      resolveGrant(
        { ".factory.json": escalated },
        { lane: "factory-checks", activity: "run-checks" },
      ),
    (error) =>
      error instanceof Rejection &&
      error.name === "Rejection" &&
      error.code === "forbidden-by-lane",
  );
});

test("DEFAULT_GRANTS_BY_EFFECT keeps contents:write + pull-requests:write exclusively on merge", () => {
  assert.deepEqual(DEFAULT_GRANTS_BY_EFFECT["mutate-branch"], {
    contents: "write",
    "pull-requests": "read",
    issues: "read",
  });
  for (const [effect, grant] of Object.entries(DEFAULT_GRANTS_BY_EFFECT)) {
    if (effect === "merge") {
      assert.equal(grant.contents, "write");
      assert.equal(grant["pull-requests"], "write");
    } else {
      assert.equal(
        grant.contents === "write" && grant["pull-requests"] === "write",
        false,
        `non-merge effect "${effect}" must not combine contents:write with pull-requests:write`,
      );
    }
  }
  const workConfig = JSON.stringify({
    schemaVersion: 1,
    stages: { work: { enabled: true } },
  });
  const resolved = resolveGrant(
    { ".factory.json": workConfig },
    { lane: "factory-work", activity: "resolve-issue" },
  );
  assert.equal(resolved.effect, "mutate-branch");
  assert.deepEqual(resolved.grant, {
    contents: "write",
    "pull-requests": "read",
    issues: "read",
  });

  const defaultMergeConfig = JSON.stringify({
    schemaVersion: 1,
    stages: { merge: { enabled: true } },
  });
  assert.throws(
    () =>
      resolveGrant(
        { ".factory.json": defaultMergeConfig },
        { lane: "factory-pr-pipeline-merge", activity: "merge" },
      ),
    /lane "factory-pr-pipeline-merge" is disabled/u,
  );

  const mergeConfig = JSON.stringify({
    schemaVersion: 1,
    stages: { merge: { enabled: true } },
    lanes: { "factory-pr-pipeline-merge": { enabled: true } },
  });
  const mergeResolved = resolveGrant(
    { ".factory.json": mergeConfig },
    { lane: "factory-pr-pipeline-merge", activity: "merge" },
  );
  assert.equal(mergeResolved.effect, "merge");
  assert.deepEqual(mergeResolved.grant, {
    contents: "write",
    "pull-requests": "write",
    issues: "write",
  });

  assert.deepEqual(DEFAULT_GRANTS_BY_EFFECT["publish-pr"], {
    contents: "read",
    "pull-requests": "write",
    issues: "write",
  });
  const writerConfig = JSON.stringify({
    schemaVersion: 1,
    stages: {
      work: { enabled: true },
      sweep: { enabled: true },
      unblock: { enabled: true },
    },
    lanes: { "factory-pr-pipeline-unblock": { enabled: true } },
  });
  for (const lane of ["factory-work", "factory-sweep"]) {
    const openPrResolved = resolveGrant(
      { ".factory.json": writerConfig },
      { lane, activity: "open-pr" },
    );
    assert.equal(openPrResolved.effect, "publish-pr");
    assert.deepEqual(openPrResolved.grant, {
      contents: "read",
      "pull-requests": "write",
      issues: "write",
    });
  }
  const unblockResolved = resolveGrant(
    { ".factory.json": writerConfig },
    { lane: "factory-pr-pipeline-unblock", activity: "unblock" },
  );
  assert.equal(unblockResolved.effect, "mutate-branch");
  assert.deepEqual(unblockResolved.grant, {
    contents: "write",
    "pull-requests": "read",
    issues: "read",
  });
  assert.throws(
    () =>
      resolveGrant(
        {
          ".factory.json": JSON.stringify({
            schemaVersion: 1,
            stages: { unblock: { enabled: true } },
          }),
        },
        { lane: "factory-pr-pipeline-unblock", activity: "unblock" },
      ),
    /lane "factory-pr-pipeline-unblock" is disabled/u,
  );
});

test("Config loader supports multi-agent presets, pipeline executionMode/stageOrder, and conveyor.simplify cadence", () => {
  const defaults = loadConfig({ ".factory.json": TIER1 });
  assert.equal(defaults.pipeline.executionMode, "parallel");
  assert.deepEqual(defaults.pipeline.stageOrder, [
    "code-review",
    "security-review",
    "spec-verify",
    "bugbot-triage",
  ]);
  assert.equal(defaults.conveyor.simplify.trigger, "post-merge-count");
  assert.equal(defaults.conveyor.simplify.everyMerges, 15);
  assert.equal(defaults.conveyor.simplify.intervalHours, 24);

  const custom = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      routing: {
        defaultAdapter: "codex",
        stages: {
          "security-review": { adapter: "gemini", model: "gemini-2.5-pro" },
        },
      },
      pipeline: {
        executionMode: "sync",
        stageOrder: ["code-review", "security-review", "spec-verify"],
      },
      conveyor: {
        simplify: {
          trigger: "post-merge-interval",
          everyMerges: 8,
          intervalHours: 12,
        },
      },
    }),
  });
  assert.equal(custom.routing.defaultAdapter, "codex");
  assert.equal(custom.routing.stages["security-review"]?.adapter, "gemini");
  assert.equal(custom.pipeline.executionMode, "sync");
  assert.deepEqual(custom.pipeline.stageOrder, [
    "code-review",
    "security-review",
    "spec-verify",
  ]);
  assert.equal(custom.conveyor.simplify.trigger, "post-merge-interval");
  assert.equal(custom.conveyor.simplify.everyMerges, 8);
  assert.equal(custom.conveyor.simplify.intervalHours, 12);
  assert.equal(custom.conveyor.postMergeSimplifyEvery, 8);

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          pipeline: {
            executionMode: "sync",
            stageOrder: ["security-review", "code-review"],
          },
        }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          conveyor: {
            postMergeSimplifyEvery: 10,
            simplify: { everyMerges: 20 },
          },
        }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          conveyor: { postMergeSimplifyEvery: 500 },
        }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          pipeline: {
            executionMode: "sync",
            stageOrder: ["code-review", "code-review"],
          },
        }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          conveyor: { simplify: { trigger: "invalid-mode" } },
        }),
      }),
    ConfigValidationError,
  );
});

test("Config loader resolves reviewers.trustedBots and checks.tools with strict allowlist validation", () => {
  const defaults = loadConfig({ ".factory.json": TIER1 });
  assert.deepEqual(defaults.reviewers.trustedBots, [
    "claude",
    "chatgpt-codex-connector",
  ]);
  assert.deepEqual(defaults.checks.tools, []);

  const custom = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      checks: {
        tools: [
          "shfmt",
          "typos",
          "ruff",
          "shellcheck",
          "zip",
          "markdownlint-cli2",
          "pyright",
          "pytest",
          "shfmt",
        ],
      },
      reviewers: {
        trustedBots: [
          "cursor-bugbot[bot]",
          "Claude",
          "cursor-bugbot",
          "chatgpt-codex-connector",
        ],
      },
    }),
  });
  assert.deepEqual(custom.checks.tools, [
    "shfmt",
    "typos",
    "ruff",
    "shellcheck",
    "zip",
    "markdownlint-cli2",
    "pyright",
    "pytest",
  ]);
  assert.deepEqual(custom.reviewers.trustedBots, [
    "cursor-bugbot",
    "claude",
    "chatgpt-codex-connector",
  ]);

  const emptyBots = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      reviewers: { trustedBots: [] },
    }),
  });
  assert.deepEqual(emptyBots.reviewers.trustedBots, []);

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          checks: { tools: ["shfmt", "arbitrary-binary"] },
        }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          reviewers: { trustedBots: ["bad bot!"] },
        }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          reviewers: { unknownKey: true },
        }),
      }),
    ConfigValidationError,
  );
});

test("parseRouting denies haiku aliases and claude-haiku-* models citing routing-rubric.md", () => {
  assert.deepEqual(CAPABILITY_TIERS, {
    frontier: "best",
    strong: "opus",
    fast: "sonnet",
  });
  assert.deepEqual(EFFORT_ESCALATION, {
    workerStart: "medium",
    onFailure: "high",
  });

  for (const forbidden of [
    "haiku",
    "HAIKU",
    "haiku[1m]",
    "claude-haiku-4-5",
    "claude-haiku-4-5-20251001",
    "claude-3-5-haiku-20241022",
    "anthropic.claude-haiku-4-5-v1:0",
  ]) {
    assert.equal(isForbiddenHaikuModel(forbidden), true, forbidden);
    assert.equal(resolveClaudeCapabilityTier(forbidden), null, forbidden);
    assert.throws(
      () =>
        loadConfig({
          ".factory.json": JSON.stringify({
            schemaVersion: 1,
            routing: {
              stages: {
                intake: { adapter: "claude", model: forbidden },
              },
            },
          }),
        }),
      (error) =>
        error instanceof ConfigValidationError &&
        /routing-rubric\.md/u.test(error.message) &&
        /haiku/iu.test(error.message),
      `expected haiku model "${forbidden}" to be rejected`,
    );
  }

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: { stages: { work: { model: "   " } } },
        }),
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: { stages: { work: { escalateOn: ["valid", ""] } } },
        }),
      }),
    ConfigValidationError,
  );
});

test("parseRouting enforces verifier >= worker and security-review frontier/strong capability floors", () => {
  assert.equal(resolveClaudeCapabilityTier("best"), "frontier");
  assert.equal(resolveClaudeCapabilityTier("fable"), "frontier");
  assert.equal(resolveClaudeCapabilityTier("opus"), "strong");
  assert.equal(resolveClaudeCapabilityTier("claude-opus-4-7"), "strong");
  assert.equal(resolveClaudeCapabilityTier("sonnet"), "fast");
  assert.equal(resolveClaudeCapabilityTier("claude-sonnet-4-6"), "fast");
  assert.equal(resolveClaudeCapabilityTier("gpt-5.3-codex"), null);

  const canonical = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      routing: {
        defaultAdapter: "claude",
        stages: {
          intake: { model: "sonnet", effort: "medium" },
          dossier: { model: "sonnet", effort: "medium" },
          work: {
            model: "opus",
            effort: "medium",
            escalateOn: ["deterministic-failure"],
          },
          "code-review": { model: "opus", effort: "high" },
          "security-review": { model: "best", effort: "high" },
          "spec-verify": { model: "opus", effort: "high" },
          unblock: {
            model: "opus",
            effort: "medium",
            escalateOn: ["deterministic-failure"],
          },
          sweep: { model: "sonnet", effort: "medium" },
        },
      },
    }),
  });
  assert.equal(canonical.routing.stages["security-review"]?.model, "best");
  assert.equal(canonical.routing.stages["code-review"]?.model, "opus");

  const strongSecurity = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      routing: {
        stages: {
          work: { model: "opus" },
          "code-review": { model: "opus" },
          "security-review": { model: "opus" },
        },
      },
    }),
  });
  assert.equal(strongSecurity.routing.stages["security-review"]?.model, "opus");

  const fastWorker = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      routing: {
        stages: {
          work: { model: "sonnet" },
          "code-review": { model: "sonnet" },
        },
      },
    }),
  });
  assert.equal(fastWorker.routing.stages["code-review"]?.model, "sonnet");

  const frontierAll = loadConfig({
    ".factory.json": JSON.stringify({
      schemaVersion: 1,
      routing: {
        stages: {
          work: { model: "best" },
          "code-review": { model: "best" },
          "security-review": { model: "best" },
        },
      },
    }),
  });
  assert.equal(frontierAll.routing.stages.work?.model, "best");

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: {
            stages: {
              work: { model: "opus" },
              "code-review": { model: "sonnet" },
            },
          },
        }),
      }),
    (error) =>
      error instanceof ConfigValidationError &&
      /verifier >= worker/u.test(error.message),
  );
  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: {
            stages: {
              "code-review": { model: "claude-sonnet-4-6" },
            },
          },
        }),
      }),
    (error) =>
      error instanceof ConfigValidationError &&
      /verifier >= worker/u.test(error.message),
  );

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: {
            stages: {
              work: { model: "claude-opus-4-7" },
              "spec-verify": { model: "claude-sonnet-4-6" },
            },
          },
        }),
      }),
    (error) =>
      error instanceof ConfigValidationError &&
      /verifier >= worker/u.test(error.message),
  );

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: {
            stages: {
              work: { model: "sonnet" },
              "security-review": { model: "sonnet" },
            },
          },
        }),
      }),
    (error) =>
      error instanceof ConfigValidationError &&
      /security-review floor/u.test(error.message),
  );

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: {
            stages: {
              work: { model: "best" },
              "code-review": { model: "best" },
              "security-review": { model: "opus" },
            },
          },
        }),
      }),
    (error) =>
      error instanceof ConfigValidationError &&
      /verifier >= worker/u.test(error.message),
  );

  assert.throws(
    () =>
      loadConfig({
        ".factory.json": JSON.stringify({
          schemaVersion: 1,
          routing: {
            stages: {
              work: { model: "best" },
            },
          },
        }),
      }),
    (error) =>
      error instanceof ConfigValidationError &&
      /code-review/u.test(error.message) &&
      /verifier >= worker/u.test(error.message),
  );
});

test("resolveTierForAdapter maps capability tiers per provider and rejects cross-vendor alias leaks", () => {
  assert.deepEqual(PROVIDER_TIER_ROUTING.claude.tierModels, {
    frontier: "best",
    strong: "opus",
    fast: "sonnet",
  });
  assert.deepEqual(PROVIDER_TIER_ROUTING.claude.dispatchTierModels, {
    frontier: "opus",
    strong: "opus",
    fast: "sonnet",
  });

  const claudeFrontier = resolveTierForAdapter({
    adapter: "claude",
    tier: "frontier",
    defaultEffort: "high",
  });
  assert.equal(claudeFrontier.model, "best");
  assert.equal(claudeFrontier.dispatchModel, "opus");
  assert.equal(claudeFrontier.effort, "high");
  assert.equal(claudeFrontier.supportsEffortFlag, true);

  const claudeFrontierDispatch = resolveTierForAdapter({
    adapter: "claude",
    tier: "frontier",
    defaultEffort: "high",
    dispatch: true,
  });
  assert.equal(claudeFrontierDispatch.model, "opus");

  assert.equal(
    resolveTierForAdapter({ adapter: "claude", tier: "strong" }).model,
    "opus",
  );
  assert.equal(
    resolveTierForAdapter({ adapter: "claude", tier: "fast" }).model,
    "sonnet",
  );

  for (const adapter of /** @type {const} */ ([
    "codex",
    "gemini",
    "custom-command",
  ])) {
    for (const tier of /** @type {const} */ (["frontier", "strong", "fast"])) {
      const resolved = resolveTierForAdapter({
        adapter,
        tier,
        defaultEffort: "high",
      });
      assert.equal(resolved.model, "", `${adapter}/${tier} must omit model`);
      assert.equal(resolved.dispatchModel, "");
      assert.equal(resolved.effort, "", `${adapter}/${tier} must omit effort`);
      assert.equal(resolved.supportsEffortFlag, false);
    }
  }

  assert.equal(
    resolveTierForAdapter({
      adapter: "codex",
      tier: "strong",
      explicitModel: "gpt-5.3-codex",
    }).model,
    "gpt-5.3-codex",
  );
  assert.equal(
    resolveTierForAdapter({
      adapter: "gemini",
      tier: "frontier",
      explicitModel: "gemini-2.5-pro",
    }).model,
    "gemini-2.5-pro",
  );
  assert.equal(
    resolveTierForAdapter({
      adapter: "custom-command",
      tier: "fast",
      explicitModel: "local-v1",
    }).model,
    "local-v1",
  );

  for (const model of [
    "best",
    "fable",
    "opus",
    "sonnet",
    "haiku",
    "claude-opus-4-7",
  ]) {
    assert.equal(isClaudeModelIdentifier(model), true, model);
    for (const adapter of /** @type {const} */ ([
      "codex",
      "gemini",
      "custom-command",
    ])) {
      assert.throws(
        () =>
          resolveTierForAdapter({
            adapter,
            tier: "strong",
            explicitModel: model,
          }),
        RangeError,
        `${adapter} must reject Claude model/alias "${model}"`,
      );
    }
  }

  assert.ok(
    validateAdapterModelCompatibility("claude", "gpt-5.3-codex", "m") !== null,
  );
  assert.ok(
    validateAdapterModelCompatibility("codex", "gemini-2.5-pro", "m") !== null,
  );
  assert.ok(
    validateAdapterModelCompatibility("gemini", "gpt-5.3-codex", "m") !== null,
  );
  assert.equal(
    validateAdapterModelCompatibility("custom-command", "gpt-5.3-codex", "m"),
    null,
  );

  for (const badCfg of [
    {
      defaultAdapter: "codex",
      stages: { work: { model: "opus" } },
    },
    {
      stages: { "code-review": { adapter: "gemini", model: "best" } },
    },
    {
      stages: {
        sweep: {
          adapter: "custom-command",
          command: ["my-agent"],
          model: "sonnet",
        },
      },
    },
    {
      stages: { work: { adapter: "codex", model: "haiku" } },
    },
    {
      stages: { work: { adapter: "claude", model: "gpt-5.3-codex" } },
    },
  ]) {
    assert.throws(
      () =>
        loadConfig({
          ".factory.json": JSON.stringify({
            schemaVersion: 1,
            routing: badCfg,
          }),
        }),
      ConfigValidationError,
    );
  }

  assert.throws(
    () =>
      resolveTierForAdapter({
        adapter: /** @type {any} */ ("unknown"),
        tier: "fast",
      }),
    RangeError,
  );
  assert.throws(
    () =>
      resolveTierForAdapter({
        adapter: "claude",
        tier: /** @type {any} */ ("tiny"),
      }),
    RangeError,
  );
});
