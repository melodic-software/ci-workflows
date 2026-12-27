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
import { parseSyncStepOptions, renderSyncPrBody, runSyncStep } from "./run-contract-sync-step.mjs";
import { assertPureVendorModule } from "./vendor-module-purity.mjs";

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
    /dynamic import\(\) is forbidden/,
  );
  assert.throws(
    () => assertPureVendorModule("a.js", 'import fs from "node:fs";'),
    /forbidden node:\* builtin import/,
  );
  assert.throws(
    () => assertPureVendorModule("a.js", 'export const f = () => fetch("https://example.com");'),
    /network fetch\(\) is forbidden/,
  );
  assert.throws(
    () => assertPureVendorModule("a.js", 'import ajv from "ajv";'),
    /non-relative import ajv is forbidden/,
  );
  assert.throws(
    () => assertPureVendorModule("configuration/a.js", 'import x from "../../outside.js";'),
    /parent escape import/,
  );
});

test("flat layout with manifest builds pure ESM+DTS bundle, executes loadConfig, and detects tamper", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "bundle-flat-test-"));
  const resolverDir = join(workDir, "vendor", "automation-config-resolver");
  try {
    const contracts = buildConsumerContracts({
      sourceRoot: DEFAULT_SOURCE_ROOT,
      sourceCommit: FAKE_SHA,
      layout: "flat",
      includeManifest: true,
      includeSchemas: false,
      includeRetry: true,
    });
    assert.ok(contracts.modules.has("configuration/index.js"));
    assert.ok(contracts.modules.has("configuration/index.d.ts"));
    assert.ok(contracts.modules.has("kernel/index.js"));
    assert.ok(contracts.modules.has("kernel/index.d.ts"));
    assert.ok(contracts.modules.has("runtime/retry.js"));
    assert.ok(contracts.manifest !== null);
    assert.equal(contracts.manifest.sourceCommit, FAKE_SHA);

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

test("shared layout with schemas builds automation-console structure and detects schema drift", () => {
  const workDir = mkdtempSync(join(tmpdir(), "bundle-shared-test-"));
  const resolverDir = join(workDir, "schemas", "automation-config-resolver");
  const schemasDir = join(workDir, "schemas", "v1");
  try {
    const contracts = buildConsumerContracts({
      sourceRoot: DEFAULT_SOURCE_ROOT,
      sourceCommit: FAKE_SHA,
      layout: "shared",
      includeManifest: false,
      includeSchemas: true,
    });
    assert.ok(contracts.modules.has("shared/configuration/index.js"));
    assert.ok(contracts.modules.has("shared/configuration/validators.js"));
    assert.ok(contracts.modules.has("shared/kernel/index.js"));
    assert.ok(contracts.schemas?.has("automation.schema.json"));

    syncConsumerTargets({ resolverDir, schemasDir }, contracts);
    const ok = checkConsumerTargets({ resolverDir, schemasDir }, contracts, {
      expectManifest: false,
    });
    assert.equal(ok.ok, true, ok.errors.join("\n"));

    writeFileSync(join(schemasDir, "automation.schema.json"), "{}\n", "utf8");
    const drifted = checkConsumerTargets({ resolverDir, schemasDir }, contracts, {
      expectManifest: false,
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
    () => parseSyncStepOptions('{"resolverDir":"out","includeRetry":"true"}'),
    /includeRetry must be a boolean/,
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
