import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  buildConsumerContracts,
  checkConsumerTargets,
  DEFAULT_SOURCE_ROOT,
  syncConsumerTargets,
  verifyManifestOnDisk,
} from "./build-consumer-bundle.mjs";
import { assertPureVendorModule } from "./bundle-compiler.mjs";
import { parseSyncStepOptions, renderSyncPrBody, runSyncStep } from "./run-contract-sync-step.mjs";

const FAKE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("assertPureVendorModule permits relative imports and comments/strings mentioning forbidden tokens", () => {
  assert.doesNotThrow(() =>
    assertPureVendorModule(
      "configuration/loader.js",
      `
      // fetch() and node:fs inside comment are ignored
      import { x } from "./defaults.js";
      import { y } from "../kernel/index.js";
      const msg = "import() and fetch() in string";
      const re = /fetch\\(/;
      const tpl = \`hello \${x} world\`;
      export { x, y, msg, re, tpl };
    `,
    ),
  );
});

test("assertPureVendorModule rejects dynamic import, node builtins, fetch, bare specifiers, and parent escapes", () => {
  assert.throws(
    () => assertPureVendorModule("a.js", 'const m = import("./b.js");'),
    /forbidden dynamic import\/require\/eval/,
  );
  assert.throws(
    () => assertPureVendorModule("a.js", 'import fs from "node:fs";'),
    /forbidden node:\* builtin import/,
  );
  assert.throws(
    () => assertPureVendorModule("a.js", 'export const f = () => fetch("https://example.com");'),
    /forbidden host global reference/,
  );
  assert.throws(
    () => assertPureVendorModule("a.js", "export const p = () => process.env.SECRET;"),
    /forbidden host global reference/,
  );
  assert.throws(
    () => assertPureVendorModule("a.js", 'import ajv from "ajv";'),
    /non-relative import "ajv" is forbidden/,
  );
  assert.throws(
    () => assertPureVendorModule("configuration/a.js", 'import x from "../../outside.js";'),
    /parent escape import/,
  );
});

test("flat layout with manifest builds minimal default ESM+DTS bundle, executes loadConfig, and detects tamper", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "bundle-flat-test-"));
  const resolverDir = join(workDir, "vendor", "automation-config-resolver");
  try {
    const contracts = buildConsumerContracts({
      sourceRoot: DEFAULT_SOURCE_ROOT,
      sourceCommit: FAKE_SHA,
      layout: "flat",
      includeManifest: true,
      includeSchemas: false,
    });
    assert.ok(contracts.modules.has("configuration/index.js"));
    assert.ok(contracts.modules.has("configuration/index.d.ts"));
    assert.ok(contracts.modules.has("kernel/index.js"));
    assert.ok(contracts.modules.has("kernel/index.d.ts"));
    assert.equal(contracts.modules.has("runtime/retry-policy.js"), false);
    assert.equal(contracts.modules.has("code-hosting/pr-snapshot-parser.js"), false);
    assert.equal(contracts.modules.has("telemetry/otlp-primitives.js"), false);
    assert.ok(contracts.manifest !== null);
    assert.equal(contracts.manifest.sourceCommit, FAKE_SHA);
    assert.deepEqual(contracts.manifest.exports, ["./config", "./types"]);

    syncConsumerTargets({ resolverDir }, contracts);
    const verified = checkConsumerTargets({ resolverDir }, contracts, {
      expectManifest: true,
    });
    assert.equal(verified.ok, true, verified.errors.join("\n"));

    const offline = verifyManifestOnDisk(resolverDir);
    assert.equal(offline.ok, true, offline.errors.join("\n"));

    const mod = await import(pathToFileURL(join(resolverDir, "configuration", "index.js")).href);
    const resolved = mod.loadConfigStrict({ schemaVersion: 1 });
    assert.equal(resolved.schemaVersion, 1);

    const manifestPath = join(resolverDir, "manifest.json");
    const origManifest = readFileSync(manifestPath, "utf8");
    const bumpedManifest = JSON.parse(origManifest);
    bumpedManifest.version = "9.9.9";
    writeFileSync(manifestPath, `${JSON.stringify(bumpedManifest, null, 2)}\n`, "utf8");
    const metaDrift = checkConsumerTargets({ resolverDir }, contracts, { expectManifest: true });
    assert.equal(metaDrift.ok, false);
    assert.ok(metaDrift.errors.some((e) => e.includes("manifest.json version drift")));
    writeFileSync(manifestPath, origManifest, "utf8");

    const targetFile = join(resolverDir, "configuration", "index.js");
    writeFileSync(targetFile, `${readFileSync(targetFile, "utf8")}\n// tampered\n`, "utf8");
    const tampered = verifyManifestOnDisk(resolverDir);
    assert.equal(tampered.ok, false);
    assert.ok(tampered.errors.some((e) => e.includes("SHA-256 mismatch")));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("shared layout with slices, manifest, and schemas builds and executes all pure slices cleanly", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "bundle-shared-test-"));
  const resolverDir = join(workDir, "schemas", "automation-config-resolver");
  const schemasDir = join(workDir, "schemas", "v1");
  try {
    const contracts = buildConsumerContracts({
      sourceRoot: DEFAULT_SOURCE_ROOT,
      sourceCommit: FAKE_SHA,
      layout: "shared",
      slices: ["retry-policy", "pr-snapshot", "telemetry-primitives"],
      includeManifest: true,
      includeSchemas: true,
    });
    assert.ok(contracts.modules.has("shared/configuration/index.js"));
    assert.ok(contracts.modules.has("shared/configuration/validators.js"));
    assert.ok(contracts.modules.has("shared/kernel/index.js"));
    assert.ok(contracts.modules.has("shared/runtime/retry-policy.js"));
    assert.ok(contracts.modules.has("shared/code-hosting/pr-snapshot-parser.js"));
    assert.ok(contracts.modules.has("shared/telemetry/sha256-pure.js"));
    assert.ok(contracts.modules.has("shared/telemetry/trace-context.js"));
    assert.ok(contracts.modules.has("shared/telemetry/otlp-primitives.js"));
    assert.ok(contracts.manifest !== null);
    assert.deepEqual(contracts.manifest.exports, [
      "./config",
      "./types",
      "./code-hosting/pr-snapshot-parser",
      "./runtime/retry-policy",
      "./telemetry/otlp-primitives",
      "./telemetry/sha256-pure",
      "./telemetry/trace-context",
    ]);
    assert.ok(contracts.schemas?.has("automation.schema.json"));

    syncConsumerTargets({ resolverDir, schemasDir }, contracts);
    const ok = checkConsumerTargets({ resolverDir, schemasDir }, contracts, {
      expectManifest: true,
    });
    assert.equal(ok.ok, true, ok.errors.join("\n"));

    const offline = verifyManifestOnDisk(resolverDir);
    assert.equal(offline.ok, true, offline.errors.join("\n"));

    const retryMod = await import(
      pathToFileURL(join(resolverDir, "shared", "runtime", "retry-policy.js")).href
    );
    assert.equal(retryMod.isRetryableHttpStatus(429), true);
    assert.equal(retryMod.parseRetryAfterMs({ "Retry-After": "2" }), 2000);

    const prMod = await import(
      pathToFileURL(join(resolverDir, "shared", "code-hosting", "pr-snapshot-parser.js")).href
    );
    const pr = prMod.parseGitHubPrSnapshot({
      number: 12,
      headRefOid: "deadbeef1234",
      checks: [{ name: "ci", status: "COMPLETED", conclusion: null }],
    });
    assert.equal(pr.checks[0]?.state, "FAILURE");

    const traceMod = await import(
      pathToFileURL(join(resolverDir, "shared", "telemetry", "trace-context.js")).href
    );
    const otlpMod = await import(
      pathToFileURL(join(resolverDir, "shared", "telemetry", "otlp-primitives.js")).href
    );
    const ctx = traceMod.deriveTraceContext({ runId: "r-1", stage: "sync" });
    const span = otlpMod.buildOtlpSpanRecord({
      traceparent: ctx.traceparent,
      spanName: "automation.sync",
      startTimeUnixNano: "1",
      endTimeUnixNano: "2",
      statusCode: "OK",
      scopeName: "automation-console",
      serviceName: "automation-console",
      attributes: otlpMod.buildAutomationSpanAttributes({
        stage: "sync",
        harness: "claude-code",
        provider: "anthropic",
        workType: "coding",
        routingEnforcement: "catalog-enforced",
        stopReason: "completed",
        status: "pass",
        runId: "r-1",
        model: "claude-sonnet-4-6",
        turnsUsed: 1,
        durationMs: 100,
        inputTokens: 10,
        outputTokens: 5,
      }),
    });
    assert.equal(span.resourceSpans[0]?.scopeSpans[0]?.scope.name, "automation-console");

    writeFileSync(join(schemasDir, "automation.schema.json"), "{}\n", "utf8");
    const drifted = checkConsumerTargets({ resolverDir, schemasDir }, contracts, {
      expectManifest: true,
    });
    assert.equal(drifted.ok, false);
    assert.ok(
      drifted.errors.some((e) => e.includes("schemas: content drift: automation.schema.json")),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("parseSyncStepOptions rejects unknown keys, path traversal, root/git targets, non-booleans, and multiline values", () => {
  assert.throws(() => parseSyncStepOptions('{"unknown":true}'), /Unknown options-json key/);
  for (const badPath of ["../escape", ".", "./", "a/..", ".git", ".git/hooks"]) {
    assert.throws(
      () => parseSyncStepOptions(JSON.stringify({ resolverDir: badPath })),
      /relative path inside the workspace/,
    );
  }
  assert.throws(
    () => parseSyncStepOptions('{"resolverDir":"out","manifest":"false"}'),
    /manifest must be a boolean/,
  );
  assert.throws(
    () => parseSyncStepOptions('{"resolverDir":"out","slices":"retry-policy"}'),
    /slices must be an array/,
  );
  assert.throws(
    () => parseSyncStepOptions('{"resolverDir":"out","slices":["unknown-slice"]}'),
    /Unknown capability slice "unknown-slice"/,
  );
  assert.deepEqual(
    parseSyncStepOptions(
      '{"resolverDir":"out","slices":["configuration","kernel","telemetry-primitives","retry-policy"]}',
    ).slices,
    ["retry-policy", "telemetry-primitives"],
  );
  assert.throws(
    () => parseSyncStepOptions('{"resolverDir":"out","branch":"a\\nb"}'),
    /single-line string/,
  );
  const body = renderSyncPrBody({
    sourceCommit: FAKE_SHA,
    compilerVersion: "7.1.2",
    resolverCount: 4,
    schemaCount: 2,
    postMergeNote: "Dispatch deploy.",
  });
  assert.match(body, /Dispatch deploy\./u);
  assert.match(body, /4 resolver file\(s\), 2 schema file\(s\)/u);
});

test("runSyncStep detects drift in check mode and writes outputs and PR body in sync mode", () => {
  const workDir = mkdtempSync(join(tmpdir(), "sync-step-test-"));
  const outputPath = join(workDir, "github-output");
  const prBodyPath = join(workDir, "pr-body.md");
  try {
    const optionsJson = JSON.stringify({
      resolverDir: "vendor/resolver",
      layout: "flat",
      manifest: true,
      branch: "chore/sync-test",
    });
    const checkOutPath = join(workDir, "check-output");
    const checkRc = runSyncStep({
      MODE: "check",
      SOURCE_ROOT: DEFAULT_SOURCE_ROOT,
      WORKSPACE_DIR: workDir,
      OPTIONS_JSON: optionsJson,
      GITHUB_OUTPUT: checkOutPath,
    });
    assert.equal(checkRc, 1);
    assert.match(readFileSync(checkOutPath, "utf8"), /drifted=true/u);

    const syncRc = runSyncStep({
      MODE: "sync",
      DRY_RUN: "false",
      SOURCE_ROOT: DEFAULT_SOURCE_ROOT,
      WORKSPACE_DIR: workDir,
      OPTIONS_JSON: optionsJson,
      GITHUB_OUTPUT: outputPath,
      PR_BODY_PATH: prBodyPath,
    });
    assert.equal(syncRc, 0);
    assert.match(readFileSync(outputPath, "utf8"), /drifted=true/u);
    assert.match(readFileSync(outputPath, "utf8"), /branch=chore\/sync-test/u);
    assert.match(readFileSync(prBodyPath, "utf8"), /## Verification/u);

    const cleanRc = runSyncStep({
      MODE: "check",
      SOURCE_ROOT: DEFAULT_SOURCE_ROOT,
      WORKSPACE_DIR: workDir,
      OPTIONS_JSON: optionsJson,
    });
    assert.equal(cleanRc, 0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
