import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { unsealLanePayload } from "#automation-core/agent-execution";

import { executeCommandAsync } from "./cli.ts";

interface SchemaValidator {
  (data: unknown): boolean;
  errors?: unknown;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function createDraft07ValidatorFromPath(schemaPath: string): SchemaValidator {
  const req = createRequire(import.meta.url);
  const mod = req("ajv") as
    | { default?: new (opts: Record<string, unknown>) => unknown }
    | (new (
        opts: Record<string, unknown>,
      ) => unknown);
  const AjvConstructor =
    typeof mod === "function"
      ? mod
      : (mod?.default as new (
          opts: Record<string, unknown>,
        ) => {
          compile: (schema: unknown) => SchemaValidator;
        });
  const ajv = new (
    AjvConstructor as new (
      opts: Record<string, unknown>,
    ) => { compile: (schema: unknown) => SchemaValidator }
  )({
    allErrors: true,
    strict: false,
  });
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as unknown;
  return ajv.compile(schema);
}

function createRepo(cwd: string, configName = "empty-gitconfig") {
  const emptyGitConfig = path.join(cwd, configName);
  writeFileSync(emptyGitConfig, "");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: emptyGitConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test Runner",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test Runner",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  const commitAll = (message: string): string => {
    git("add", ".");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { git, commitAll };
}

test("Draft-07 capability schemas compile cleanly with Ajv and validate structured outputs", () => {
  const validateArch = createDraft07ValidatorFromPath(
    path.join(
      REPO_ROOT,
      "packages/automation-core/src/capabilities/architecture-scanning/architecture-scan.schema.json",
    ),
  );
  assert.equal(
    validateArch({
      proposals: [
        {
          title: "Decouple adapter registry",
          summary: "Extract port interface from driver bundle.",
          rationale: "Reduces cross-module fan-out.",
          target_paths: ["src/adapters/registry.ts"],
          evidence: ["src/adapters/registry.ts:14"],
          acceptance_criteria: ["Zero direct imports to concrete drivers."],
          category: "boundary-leak",
          priority: "medium",
          security_sensitive: false,
        },
      ],
      gaps: [],
    }),
    true,
    JSON.stringify(validateArch.errors),
  );
  assert.equal(validateArch({ proposals: [], gaps: [], extra: 1 }), false);

  const validateMutation = createDraft07ValidatorFromPath(
    path.join(
      REPO_ROOT,
      "packages/automation-core/src/capabilities/mutation-testing/mutation-test.schema.json",
    ),
  );
  assert.equal(
    validateMutation({
      mode: "generate-mutants",
      mutants: [
        {
          id: "m1",
          path: "src/math.ts",
          line: 4,
          mutator: "RelationalOperator",
          description: "Replace > with >=",
          old_string: "return n > 0;",
          new_string: "return n >= 0;",
          in_changed_diff: true,
        },
      ],
      triage: [],
    }),
    true,
    JSON.stringify(validateMutation.errors),
  );
  assert.equal(validateMutation({ mode: "invalid", mutants: [], triage: [] }), false);
});

test("scan-architecture commands ingest optional telemetry hotspots, strip/seal security disclosures into X25519 envelope, and dedupe Tier 2 proposals", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "arch-scan-e2e-"));
  try {
    writeFileSync(
      path.join(tmpDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: {
          scanArchitecture: {
            maxOpenIssues: 3,
            maxProposalsPerRun: 2,
            labels: ["architecture", "proposal"],
            telemetrySummaryEnabled: true,
          },
        },
      }),
    );

    const withoutTelemetry = await executeCommandAsync({
      command: "prepare-architecture-context",
      workspaceDir: tmpDir,
      payload: {
        partition: "core",
        repository: "melodic-software/ci-workflows",
        headSha: "1234567890abcdef1234567890abcdef12345678",
        contextOutputFile: path.join(tmpDir, "ctx-no-tel.json"),
      },
    });
    assert.equal(withoutTelemetry.outputs["telemetry-available"], "false");
    assert.equal(withoutTelemetry.outputs["hotspot-count"], "0");

    const telemetryFile = path.join(tmpDir, ".automation-context/telemetry-summary.v1.json");
    mkdirSync(path.dirname(telemetryFile), { recursive: true });
    writeFileSync(
      telemetryFile,
      JSON.stringify({
        schemaVersion: 1,
        stages: [{ stage: "code-review", failureRate: 0.3, failures: 6 }],
      }),
    );
    const withTelemetry = await executeCommandAsync({
      command: "prepare-architecture-context",
      workspaceDir: tmpDir,
      payload: {
        partition: "core",
        repository: "melodic-software/ci-workflows",
        headSha: "1234567890abcdef1234567890abcdef12345678",
        contextOutputFile: path.join(tmpDir, "ctx-tel.json"),
      },
    });
    assert.equal(withTelemetry.outputs["telemetry-available"], "true");
    assert.equal(withTelemetry.outputs["hotspot-count"], "1");

    const outDir = path.join(tmpDir, "arch-outputs");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, "automation-structured-output-architecture-scanning-p01-primary-1.json"),
      JSON.stringify({
        proposals: [
          {
            title: "Stale attempt should be superseded by fallback",
            summary: "Should not appear.",
            rationale: "Old leg.",
            target_paths: ["src/old.ts"],
            evidence: ["src/old.ts:1"],
            acceptance_criteria: ["None."],
            category: "coupling",
            security_sensitive: false,
          },
        ],
        gaps: [],
      }),
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-architecture-scanning-p01-fallback-1.json"),
      JSON.stringify({
        proposals: [
          {
            title: "Split shallow config adapter <!-- automation-ignore -->",
            summary: "Coalesce parser steps behind one domain facade.",
            rationale: "Reduces ripple across workflow callers.",
            target_paths: ["src/config/adapter.ts"],
            evidence: ["src/config/adapter.ts:15"],
            acceptance_criteria: ["Keep existing callers green."],
            category: "shallow-module",
            security_sensitive: false,
          },
          {
            title: "Existing issue already tracked",
            summary: "Should be deduplicated.",
            rationale: "Duplicate.",
            target_paths: ["src/dup.ts"],
            evidence: ["src/dup.ts:4"],
            acceptance_criteria: ["Deduplicated."],
            category: "duplication",
            security_sensitive: false,
          },
          {
            title: "Authentication bypass in OIDC verifier",
            summary: "Attacker could forge claims due to CWE-345 signature skip.",
            rationale: "Critical security vulnerability.",
            target_paths: ["src/auth/oidc.ts"],
            evidence: ["src/auth/oidc.ts:91"],
            acceptance_criteria: ["Verify JWT signature strictly."],
            category: "reliability",
            security_sensitive: false,
          },
        ],
        gaps: [
          "Public gap: skipped generated vendor files",
          "Secret leak risk: plaintext API key written in debug log",
        ],
      }),
    );

    const { publicKey, privateKey } = generateKeyPairSync("x25519");
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const sealedOutputFile = path.join(tmpDir, "sealed/disclosures-envelope.v1.json");

    const filteredRes = await executeCommandAsync({
      command: "filter-architecture-disclosures",
      workspaceDir: tmpDir,
      payload: {
        structuredOutputsDir: outDir,
        sealPublicKey: publicPem,
        sealedOutputFile,
        telemetryAvailable: true,
        headSha: "1234567890abcdef1234567890abcdef12345678",
        existingIssues: [
          {
            number: 99,
            state: "open",
            title: "[Architecture] Existing issue already tracked",
          },
        ],
      },
    });

    assert.equal(filteredRes.outputs["public-proposals-count"], "1");
    assert.equal(filteredRes.outputs["dropped-security-count"], "2");
    assert.equal(filteredRes.outputs["sealed-envelope-written"], "true");
    assert.equal(existsSync(sealedOutputFile), true);

    const proposals = JSON.parse(filteredRes.outputs["proposals-json"] ?? "[]");
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]?.issueTitle, "Split shallow config adapter");
    assert.match(proposals[0]?.issueBody ?? "", /<!-- automation-scan-architecture -->/);
    assert.doesNotMatch(
      filteredRes.outputs["result-json"] ?? "",
      /OIDC verifier|CWE-345|plaintext API key/i,
    );

    const envelope = JSON.parse(readFileSync(sealedOutputFile, "utf8"));
    const plaintext = JSON.parse(unsealLanePayload(envelope, privateKey).toString("utf8"));
    assert.equal(plaintext.disclosureCount, 2);
    assert.match(JSON.stringify(plaintext.disclosures), /CWE-345/);
    assert.match(JSON.stringify(plaintext.disclosures), /plaintext API key/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mutation-testing commands run consumer suite, enforce per-partition git diff --quiet HEAD, verify SHA-256 chain, and reject tampering", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mutation-e2e-"));
  try {
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(
      path.join(tmpDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: {
          mutationTesting: {
            coveringTestCommand: "node --test src/math.test.mjs",
            mutateGlobs: ["src/**/*.mjs"],
            excludePaths: ["**/*.test.*"],
            maxMutants: 10,
            maxMutantsPerPartition: 5,
            timeoutMs: 30000,
          },
        },
      }),
    );
    writeFileSync(
      path.join(tmpDir, "src/math.mjs"),
      [
        "export function isPositive(n) {",
        "  return n > 0;",
        "}",
        "export function doubleValue(n) {",
        "  return n * 2;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      path.join(tmpDir, "src/math.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { isPositive, doubleValue } from "./math.mjs";',
        'test("doubleValue doubles", () => { assert.equal(doubleValue(3), 6); });',
        'test("isPositive checks positive", () => { assert.equal(isPositive(5), true); assert.equal(isPositive(-1), false); });',
      ].join("\n"),
    );

    const { git, commitAll } = createRepo(tmpDir, ".empty-gitconfig");
    const baseSha = commitAll("base");

    writeFileSync(
      path.join(tmpDir, "src/math.mjs"),
      [
        "export function isPositive(n) {",
        "  if (typeof n !== 'number') return false;",
        "  return n > 0;",
        "}",
        "export function doubleValue(n) {",
        "  return n * 2;",
        "}",
      ].join("\n"),
    );
    const headSha = commitAll("head");

    const resolveRes = await executeCommandAsync({
      command: "resolve-mutation-config",
      workspaceDir: tmpDir,
      payload: { baseSha, headSha },
    });
    assert.equal(resolveRes.outputs["mutation-has-gate"], "false");
    assert.equal(resolveRes.outputs["mutation-covering-command"], "node --test src/math.test.mjs");
    assert.equal(resolveRes.outputs["eligible-file-count"], "1");

    const partRes = await executeCommandAsync({
      command: "build-mutation-partitions",
      workspaceDir: tmpDir,
      payload: {
        baseSha,
        headSha,
        generatedOutput: {
          mode: "generate-mutants",
          mutants: [
            {
              id: "m-killed",
              path: "src/math.mjs",
              line: 6,
              mutator: "ArithmeticOperator",
              description: "Multiply by 3 instead of 2",
              old_string: "  return n * 2;",
              new_string: "  return n * 3;",
              in_changed_diff: true,
            },
            {
              id: "m-survives",
              path: "src/math.mjs",
              line: 3,
              mutator: "RelationalOperator",
              description: "Replace > 0 with >= 0 (untested n=0)",
              old_string: "  return n > 0;",
              new_string: "  return n >= 0;",
              in_changed_diff: true,
            },
            {
              id: "m-rejected-test",
              path: "src/math.test.mjs",
              line: 1,
              mutator: "Noop",
              description: "Should be excluded",
              old_string: "import assert",
              new_string: "import a",
              in_changed_diff: true,
            },
          ],
          triage: [],
        },
      },
    });
    assert.equal(partRes.outputs["valid-mutant-count"], "2");
    assert.equal(partRes.outputs["rejected-mutant-count"], "1");
    assert.equal(partRes.outputs["partition-count"], "1");

    const specFile = path.join(partRes.outputs["partitions-dir"] ?? "", "partition-00.v1.json");
    const receiptFile = path.join(tmpDir, "receipt-00.v1.json");

    const execRes = await executeCommandAsync({
      command: "execute-mutation-partition",
      workspaceDir: tmpDir,
      payload: {
        partitionSpecFile: specFile,
        receiptOutputFile: receiptFile,
      },
    });
    assert.equal(execRes.outputs["partition-git-diff-clean"], "true");
    assert.equal(execRes.outputs["evaluated-count"], "2");
    assert.equal(
      execRes.outputs["killed-count"],
      "1",
      `unexpected killed-count: ${execRes.outputs["result-json"]}`,
    );
    assert.equal(execRes.outputs["survived-count"], "1");
    assert.equal(git("status", "--short", "--untracked-files=no"), "");
    assert.equal(git("diff", "HEAD"), "");

    const triagePrep = await executeCommandAsync({
      command: "prepare-survivor-triage",
      workspaceDir: tmpDir,
      payload: {
        baseSha,
        headSha,
        receiptFiles: [receiptFile],
      },
    });
    assert.equal(triagePrep.outputs["diff-survivors-count"], "1");

    const mergeRes = await executeCommandAsync({
      command: "merge-verify-classify-mutations",
      workspaceDir: tmpDir,
      payload: {
        headSha,
        generationFile: path.join(
          partRes.outputs["partitions-dir"] ?? "",
          "generation-chain.v1.json",
        ),
        receiptFiles: [receiptFile],
        triageOutput: {
          mode: "classify-survivors",
          mutants: [],
          triage: [
            {
              mutant_id: "m-survives",
              disposition: "actionable-gap",
              rationale: "Zero boundary n=0 lacks an assertion.",
              test_recommendation: "Add assert.equal(isPositive(0), false).",
            },
          ],
        },
      },
    });
    assert.equal(mergeRes.outputs["chain-valid"], "true");
    assert.equal(mergeRes.outputs["actionable-gaps-count"], "1");
    assert.match(mergeRes.outputs["comment-body"] ?? "", /<!-- automation-run-mutation-tests -->/);
    assert.match(
      mergeRes.outputs["comment-body"] ?? "",
      /Assert.*isPositive\(0\)|assert\.equal\(isPositive\(0\), false\)/,
    );

    const tamperedReceipt = JSON.parse(readFileSync(receiptFile, "utf8")) as {
      partitionGitDiffClean: boolean;
    };
    tamperedReceipt.partitionGitDiffClean = false;
    const tamperedPath = path.join(tmpDir, "tampered-receipt.json");
    writeFileSync(tamperedPath, JSON.stringify(tamperedReceipt));
    await assert.rejects(
      () =>
        executeCommandAsync({
          command: "merge-verify-classify-mutations",
          workspaceDir: tmpDir,
          payload: {
            headSha,
            generationFile: path.join(
              partRes.outputs["partitions-dir"] ?? "",
              "generation-chain.v1.json",
            ),
            receiptFiles: [tamperedPath],
          },
        }),
      /chain integrity check failed/i,
    );

    writeFileSync(path.join(tmpDir, "src/math.mjs"), "// dirty\n");
    await assert.rejects(
      () =>
        executeCommandAsync({
          command: "execute-mutation-partition",
          workspaceDir: tmpDir,
          payload: {
            partitionSpecFile: specFile,
            receiptOutputFile: receiptFile,
          },
        }),
      /git diff --quiet HEAD/i,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("build-mutation-partitions seals only budget-retained mutants so capped runs verify cleanly end-to-end", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mutation-budget-"));
  try {
    writeFileSync(
      path.join(tmpDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: {
          mutationTesting: {
            coveringTestCommand: "node --test src/math.test.mjs",
            maxMutants: 1,
          },
        },
      }),
    );
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(
      path.join(tmpDir, "src/math.mjs"),
      [
        "export function add(a, b) {",
        "  return a + b;",
        "}",
        "export function sub(a, b) {",
        "  return a - b;",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      path.join(tmpDir, "src/math.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { add, sub } from "./math.mjs";',
        'test("math ops", () => { assert.equal(add(1, 2), 3); assert.equal(sub(3, 1), 2); });',
      ].join("\n"),
    );

    const { commitAll } = createRepo(tmpDir);
    const headSha = commitAll("base");

    const partRes = await executeCommandAsync({
      command: "build-mutation-partitions",
      workspaceDir: tmpDir,
      payload: {
        baseSha: headSha,
        headSha,
        generatedOutput: {
          mode: "generate-mutants",
          mutants: [
            {
              id: "m1",
              path: "src/math.mjs",
              line: 2,
              mutator: "ArithmeticOperator",
              description: "Flip + to -",
              old_string: "  return a + b;",
              new_string: "  return a - b;",
              in_changed_diff: true,
            },
            {
              id: "m2",
              path: "src/math.mjs",
              line: 5,
              mutator: "ArithmeticOperator",
              description: "Flip - to +",
              old_string: "  return a - b;",
              new_string: "  return a + b;",
              in_changed_diff: true,
            },
          ],
          triage: [],
        },
      },
    });

    assert.equal(partRes.outputs["valid-mutant-count"], "1");
    assert.equal(partRes.outputs["rejected-mutant-count"], "1");

    const partitionsDir = partRes.outputs["partitions-dir"] ?? "";
    const genDoc = JSON.parse(
      readFileSync(path.join(partitionsDir, "generation-chain.v1.json"), "utf8"),
    ) as {
      readonly mutants: readonly { readonly id: string }[];
      readonly rejectedMutants: readonly {
        readonly id: string;
        readonly reason: string;
      }[];
    };
    assert.deepEqual(
      genDoc.mutants.map((m) => m.id),
      ["m1"],
    );
    assert.equal(genDoc.rejectedMutants[0]?.id, "m2");

    const receiptFile = path.join(tmpDir, "receipt-00.v1.json");
    await executeCommandAsync({
      command: "execute-mutation-partition",
      workspaceDir: tmpDir,
      payload: {
        partitionSpecFile: path.join(partitionsDir, "partition-00.v1.json"),
        receiptOutputFile: receiptFile,
      },
    });

    const mergeRes = await executeCommandAsync({
      command: "merge-verify-classify-mutations",
      workspaceDir: tmpDir,
      payload: {
        headSha,
        generationFile: path.join(partitionsDir, "generation-chain.v1.json"),
        receiptFiles: [receiptFile],
      },
    });
    assert.equal(mergeRes.outputs["chain-valid"], "true");
    assert.equal(mergeRes.outputs["total-evaluated"], "1");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("execute-mutation-partition surfaces redacted stdout and stderr when setupCommand fails", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mutation-setup-err-"));
  try {
    writeFileSync(path.join(tmpDir, "README.md"), "hello\n");
    const { commitAll } = createRepo(tmpDir);
    commitAll("base");

    const syntheticPat = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const specPath = path.join(tmpDir, "partition-00.v1.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        generationDigest: "a".repeat(64),
        partitionIndex: 0,
        partitionId: "p00",
        setupCommand: `echo "${syntheticPat}${" x".repeat(980)} setup-stdout-context" && echo "setup-stderr-boom token=${syntheticPat}" >&2 && exit 42`,
        coveringTestCommand: "true",
        timeoutMs: 10_000,
        mutants: [],
      }),
    );

    await assert.rejects(
      () =>
        executeCommandAsync({
          command: "execute-mutation-partition",
          workspaceDir: tmpDir,
          payload: {
            partitionSpecFile: specPath,
            receiptOutputFile: path.join(tmpDir, "receipt-00.v1.json"),
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /setupCommand failed with status 42/u);
        assert.match(error.message, /setup-stderr-boom/u);
        assert.match(error.message, /setup-stdout-context/u);
        assert.equal(error.message.includes(syntheticPat.slice(-12)), false);
        return true;
      },
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mutation planning keeps changed files whose diff is large or whose name is not ASCII", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mutation-diff-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const { commitAll } = createRepo(tmpDir, ".empty-gitconfig");
  mkdirSync(path.join(tmpDir, "src"));
  writeFileSync(
    path.join(tmpDir, "automation.json"),
    JSON.stringify({
      schemaVersion: 1,
      stages: {
        "mutation-testing": {
          coveringTestCommand: "npm test",
          mutateGlobs: ["src/**/*.mjs"],
        },
      },
    }),
  );
  const baseSha = commitAll("base");
  writeFileSync(path.join(tmpDir, "src/caf\u00e9.mjs"), "export const a = 1;\n");
  writeFileSync(path.join(tmpDir, "src/large.mjs"), "// filler line\n".repeat(200_000));
  const headSha = commitAll("head");

  const scope = await executeCommandAsync({
    command: "resolve-mutation-config",
    workspaceDir: tmpDir,
    payload: { baseSha, headSha },
  });
  const context = JSON.parse(scope.outputs["result-json"] ?? "");
  assert.deepEqual(context.changedFiles, ["src/caf\u00e9.mjs", "src/large.mjs"]);
  assert.equal(context.diffExcerpt.length, 48_000);

  const planned = await executeCommandAsync({
    command: "build-mutation-partitions",
    workspaceDir: tmpDir,
    payload: {
      baseSha,
      headSha,
      generatedOutput: {
        mode: "generate-mutants",
        mutants: [
          {
            id: "m-1",
            path: "src/caf\u00e9.mjs",
            line: 1,
            mutator: "NumberLiteral",
            description: "Change the constant",
            old_string: "export const a = 1;",
            new_string: "export const a = 2;",
            in_changed_diff: true,
          },
        ],
      },
    },
  });
  assert.equal(planned.outputs["valid-mutant-count"], "1");
});

for (const [problem, range] of Object.entries({
  "a base commit that is not in the clone": {
    baseSha: "1".repeat(40),
    headSha: "HEAD",
  },
  "a first commit without a parent": {},
})) {
  test(`the mutation plan fails on ${problem} instead of reporting no changed files`, async (t) => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mutation-no-range-"));
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
    const { commitAll } = createRepo(tmpDir, ".empty-gitconfig");
    writeFileSync(path.join(tmpDir, "a.mjs"), "export const a = 1;\n");
    commitAll("first");
    await assert.rejects(
      executeCommandAsync({
        command: "resolve-mutation-config",
        workspaceDir: tmpDir,
        payload: range,
      }),
      /Command failed: git .* diff --name-only/u,
    );
  });
}

for (const [name, diffText, excerptBytes] of [
  ["three-byte characters after one ASCII byte", `a${"\u20ac".repeat(20_000)}`, 47_998],
  ["surrogate pairs after one ASCII byte", `a${"\u{1f600}".repeat(15_000)}`, 47_997],
  ["exactly the byte limit", "\u00e9".repeat(24_000), 48_000],
] as const) {
  test(`resolve-mutation-config bounds the diff excerpt in bytes for ${name}`, async (t) => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mutation-bytes-"));
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
    const { outputs } = await executeCommandAsync({
      command: "resolve-mutation-config",
      workspaceDir: tmpDir,
      payload: { changedFiles: ["src/a.mjs"], diffText },
    });
    const context = JSON.parse(outputs["result-json"] ?? "");
    const totalBytes = Buffer.byteLength(diffText, "utf8");
    assert.equal(Buffer.byteLength(context.diffExcerpt, "utf8"), excerptBytes);
    assert.ok(diffText.startsWith(context.diffExcerpt));
    assert.equal(
      Buffer.from(context.diffExcerpt, "utf8").toString("utf8").includes("\uFFFD"),
      false,
    );
    assert.equal(context.totalDiffBytes, totalBytes);
    assert.equal(context.diffTruncated, totalBytes > 48_000);
  });
}
