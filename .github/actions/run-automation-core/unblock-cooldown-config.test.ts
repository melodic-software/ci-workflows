import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

test("resolve-config exports checks-pre-pr-command and active-author-cooldown-minutes including 0", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r-a-c-unblock-cfg-"));
  try {
    const cfgPath = path.join(dir, "automation.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        checks: {
          prePrCommand: "bash scripts/pre-pr-check.sh",
        },
        stages: {
          "pull-request-unblocking": {
            enabled: true,
            activeAuthorCooldownMinutes: 0,
          },
        },
      }),
      "utf8",
    );

    const resolved = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: dir,
      configPath: "automation.json",
      stage: "pull-request-unblocking",
    });
    assert.equal(resolved.outputs["checks-pre-pr-command"], "bash scripts/pre-pr-check.sh");
    assert.equal(resolved.outputs["active-author-cooldown-minutes"], "0");
    assert.equal(resolved.outputs["ad-hoc-allowed-prefetch-hosts"], "[]");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve-config exports ad-hoc-allowed-prefetch-hosts from capabilities.ad-hoc-agent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r-a-c-ad-hoc-hosts-"));
  try {
    const cfgPath = path.join(dir, "automation.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        stages: { "ad-hoc": { enabled: true } },
        capabilities: {
          "ad-hoc-agent": {
            enabled: true,
            allowedPrefetchHosts: ["threejs.org", "pixijs.com"],
          },
        },
      }),
      "utf8",
    );

    const resolved = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: dir,
      configPath: "automation.json",
      stage: "ad-hoc",
    });
    assert.equal(resolved.outputs["stage-enabled"], "true");
    assert.equal(resolved.outputs["ad-hoc-allowed-prefetch-hosts"], '["threejs.org","pixijs.com"]');
    assert.equal(resolved.outputs["setup-pre-sandbox-command"], "");
    assert.equal(resolved.outputs["setup-pre-sandbox-script-sha256"], "");
    assert.equal(resolved.outputs["setup-install-playwright"], "false");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve-config exports setup-pre-sandbox-command, setup-install-playwright, and honors GOOGLE_PROVIDER_DISABLED", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r-a-c-setup-google-"));
  const prevGoogleDisabled = process.env.GOOGLE_PROVIDER_DISABLED;
  try {
    const scriptContent = "#!/usr/bin/env sh\nexit 0\n";
    fs.writeFileSync(path.join(dir, "public-parts"), scriptContent, { mode: 0o755 });
    const expectedSha = crypto.createHash("sha256").update(scriptContent).digest("hex");
    fs.writeFileSync(
      path.join(dir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        setup: {
          preSandboxCommand: "bash public-parts",
          installPlaywright: true,
        },
        execution: {
          harnesses: ["claude-code", "gemini"],
          stages: {
            "ad-hoc": {
              enabled: true,
              harness: "gemini",
            },
          },
        },
      }),
      "utf8",
    );

    delete process.env.GOOGLE_PROVIDER_DISABLED;
    const enabled = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: dir,
      configPath: "automation.json",
      stage: "ad-hoc",
    });
    assert.equal(enabled.outputs["stage-enabled"], "true");
    assert.equal(enabled.outputs.provider, "google");
    assert.equal(enabled.outputs["setup-pre-sandbox-command"], "bash public-parts");
    assert.equal(enabled.outputs["setup-pre-sandbox-script-sha256"], expectedSha);
    assert.equal(enabled.outputs["setup-install-playwright"], "true");

    process.env.GOOGLE_PROVIDER_DISABLED = "true";
    const disabled = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: dir,
      configPath: "automation.json",
      stage: "ad-hoc",
    });
    assert.equal(disabled.outputs["stage-enabled"], "false");
    assert.match(disabled.summaryMarkdown, /GOOGLE_PROVIDER_DISABLED/u);

    await assert.rejects(
      () =>
        executeCommandAsync({
          command: "resolve-adapter",
          workspaceDir: dir,
          configPath: "automation.json",
          stage: "ad-hoc",
          payload: { provider: "google", allowedHarnesses: ["claude-code", "gemini"] },
        }),
      /GOOGLE_PROVIDER_DISABLED/u,
    );
  } finally {
    if (prevGoogleDisabled === undefined) {
      delete process.env.GOOGLE_PROVIDER_DISABLED;
    } else {
      process.env.GOOGLE_PROVIDER_DISABLED = prevGoogleDisabled;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluate-unblock skips with active-session-cooldown for recent non-bot head commit and admits when disabled", async () => {
  const basePayload = {
    unblockEnabled: true,
    prNumber: 77,
    headSha: "a".repeat(40),
    baseRef: "main",
    prState: "OPEN",
    authorLogin: "maintainer",
    headCommitTimestamp: "2026-12-25T18:20:00Z",
    headCommitAuthorLogin: "maintainer",
    headCommitAuthorIsBot: false,
    nowIso: "2026-12-25T18:25:00Z",
    failingChecks: [{ name: "ci", conclusion: "failure", excerpt: "lint failed" }],
  };

  const skipped = await executeCommandAsync({
    command: "evaluate-unblock",
    workspaceDir: process.cwd(),
    payload: basePayload,
  });
  assert.equal(skipped.outputs["unblock-eligible"], "false");
  assert.equal(skipped.outputs["unblock-status"], "skipped");
  assert.equal(skipped.outputs["unblock-reason"], "active-session-cooldown");

  const disabled = await executeCommandAsync({
    command: "evaluate-unblock",
    workspaceDir: process.cwd(),
    payload: { ...basePayload, activeAuthorCooldownMinutes: 0 },
  });
  assert.equal(disabled.outputs["unblock-eligible"], "true");
  assert.equal(disabled.outputs["unblock-status"], "eligible");
});
