import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import workflowYaml from "#scripts/workflow-yaml";

import { runPreSandboxSetup } from "./run.mjs";

const { parseWorkflow } = workflowYaml;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function makeWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pre-sandbox-setup-"));
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

test("runPreSandboxSetup runs repo-local script with matching SHA-256, scrubbed zero-token env, and no shell interpolation", (t) => {
  const cwd = makeWorkspace();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const envDump = path.join(cwd, "env-dump.json");
  const scriptPath = path.join(cwd, "public-parts");
  fs.writeFileSync(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `node -e 'const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({ argv: process.argv.slice(1), env: process.env }));' -- "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  const outcome = runPreSandboxSetup({
    cwd,
    command: "bash public-parts --ci",
    expectedSha256: sha256File(scriptPath),
    stage: "ad-hoc-draft",
    trustedPromptsOnly: "true",
    baseEnv: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PLAYWRIGHT_BROWSERS_PATH: "/opt/playwright-browsers",
      GITHUB_TOKEN: "ghs_secret_github_token",
      GH_TOKEN: "ghp_secret_gh_token",
      AGENT_CREDENTIAL: "secret_agent_credential",
      CLAUDE_CODE_OAUTH_TOKEN: "secret_claude_oauth",
      ANTHROPIC_API_KEY: "secret_anthropic_key",
      OPENAI_API_KEY: "secret_openai_key",
      GEMINI_API_KEY: "secret_gemini_key",
      CODEX_AUTH_JSON: '{"token":"secret"}',
      GITHUB_ENV: "/tmp/fake-github-env",
      GITHUB_OUTPUT: "/tmp/fake-github-output",
      GITHUB_PATH: "/tmp/fake-github-path",
    },
  });

  assert.equal(outcome.executed, true);
  assert.equal(outcome.status, 0);
  assert.equal(outcome.launcher, "bash");
  assert.deepEqual(outcome.args, ["--ci"]);

  const captured = JSON.parse(fs.readFileSync(envDump, "utf8"));
  assert.deepEqual(captured.argv, ["--ci"]);
  assert.equal(captured.env.PLAYWRIGHT_BROWSERS_PATH, "/opt/playwright-browsers");
  assert.equal(captured.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(captured.env.GIT_NO_REPLACE_OBJECTS, "1");
  for (const forbidden of [
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "AGENT_CREDENTIAL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "CODEX_AUTH_JSON",
    "GITHUB_ENV",
    "GITHUB_OUTPUT",
    "GITHUB_PATH",
  ]) {
    assert.equal(captured.env[forbidden], undefined, `must scrub ${forbidden}`);
  }
});

test("runPreSandboxSetup supports direct ./script and node script execution", (t) => {
  const cwd = makeWorkspace();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  fs.mkdirSync(path.join(cwd, "scripts"), { recursive: true });
  const marker = path.join(cwd, "ran.txt");
  const nodeScript = path.join(cwd, "scripts", "bootstrap.mjs");
  fs.writeFileSync(
    nodeScript,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(","));\n`,
  );
  const directScript = path.join(cwd, "scripts", "direct.sh");
  fs.writeFileSync(
    directScript,
    `#!/usr/bin/env sh\nprintf '%s' "$1" > ${JSON.stringify(marker)}\n`,
    { mode: 0o755 },
  );

  runPreSandboxSetup({
    cwd,
    command: "node scripts/bootstrap.mjs --mode=fast",
    expectedSha256: sha256File(nodeScript),
    stage: "work-implementation",
  });
  assert.equal(fs.readFileSync(marker, "utf8"), "--mode=fast");

  runPreSandboxSetup({
    cwd,
    command: "./scripts/direct.sh ok",
    expectedSha256: sha256File(directScript),
    stage: "ad-hoc",
  });
  assert.equal(fs.readFileSync(marker, "utf8"), "ok");
});

test("runPreSandboxSetup refuses modified scripts, missing digests, PR-head stages, untrusted overrides, symlinks, and invalid commands", (t) => {
  const cwd = makeWorkspace();
  const outsideDir = makeWorkspace();
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const sentinel = path.join(cwd, "ran-tampered.txt");
  const validScript = path.join(cwd, "public-parts");
  fs.writeFileSync(validScript, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  const trustedSha256 = sha256File(validScript);

  const outsideScript = path.join(outsideDir, "evil.sh");
  fs.writeFileSync(outsideScript, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.symlinkSync(outsideScript, path.join(cwd, "linked.sh"));

  for (const prStage of [
    "code-review",
    "security-review",
    "spec-verify",
    "pull-request-unblocking",
  ]) {
    assert.throws(
      () =>
        runPreSandboxSetup({
          cwd,
          command: "bash public-parts",
          expectedSha256: trustedSha256,
          stage: prStage,
        }),
      /not permitted on stage/u,
    );
  }

  assert.throws(
    () =>
      runPreSandboxSetup({
        cwd,
        command: "bash public-parts",
        expectedSha256: trustedSha256,
        stage: "ad-hoc",
        trustedPromptsOnly: "false",
      }),
    /trusted-prompts-only=true/u,
  );

  for (const badDigest of ["", "not-a-sha", "0".repeat(63)]) {
    assert.throws(
      () =>
        runPreSandboxSetup({
          cwd,
          command: "bash public-parts",
          expectedSha256: badDigest,
          stage: "ad-hoc",
        }),
      /64-hex trusted default-branch expectedSha256/u,
    );
  }

  fs.writeFileSync(validScript, `#!/usr/bin/env bash\ntouch ${JSON.stringify(sentinel)}\n`, {
    mode: 0o755,
  });
  assert.throws(
    () =>
      runPreSandboxSetup({
        cwd,
        command: "bash public-parts",
        expectedSha256: trustedSha256,
        stage: "work-implementation",
      }),
    /script digest mismatch/u,
  );
  assert.equal(fs.existsSync(sentinel), false, "tampered script must never execute");

  assert.throws(
    () =>
      runPreSandboxSetup({
        cwd,
        command: "bash linked.sh",
        expectedSha256: sha256File(outsideScript),
        stage: "ad-hoc",
      }),
    /refuses symlink/u,
  );

  assert.throws(
    () =>
      runPreSandboxSetup({
        cwd,
        command: "bash does-not-exist.sh",
        expectedSha256: trustedSha256,
        stage: "ad-hoc",
      }),
    /does not exist/u,
  );

  for (const bad of [
    "bash -c id",
    "node -e process.exit(0)",
    "bash ../outside.sh",
    "bash public-parts && id",
    "curl https://example.com",
  ]) {
    assert.throws(
      () =>
        runPreSandboxSetup({
          cwd,
          command: bad,
          expectedSha256: trustedSha256,
          stage: "ad-hoc",
        }),
      /failed validation/u,
    );
  }

  const noop = runPreSandboxSetup({ cwd, command: "", stage: "code-review" });
  assert.deepEqual(noop, { executed: false, status: 0 });
});

test("workflows enforce default-branch sourcing, SHA-256 pinning, and pre-patch ordering for setup.preSandboxCommand", () => {
  const expr = (body) => `\${{ ${body} }}`;
  const readWf = (name) =>
    parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"));

  const execSteps = readWf("_execute-agent.yml").jobs["run-agent"].steps;
  const setupAt = execSteps.findIndex(({ uses }) => uses?.endsWith("/run-pre-sandbox-setup"));
  const downloadPatchAt = execSteps.findIndex(
    ({ name }) => name === "Download prior checkpoint patch",
  );
  const applyPatchAt = execSteps.findIndex(({ name }) => name === "Apply prior checkpoint patch");
  const installPkgAt = execSteps.findIndex(({ uses }) => uses?.endsWith("/install-agent-packages"));
  assert.ok(setupAt !== -1, "expected run-pre-sandbox-setup step in _execute-agent.yml");
  assert.ok(
    setupAt < downloadPatchAt && downloadPatchAt < applyPatchAt && applyPatchAt < installPkgAt,
    "run-pre-sandbox-setup must execute before prior checkpoint patch download/apply and package install",
  );
  assert.equal(
    execSteps[setupAt].with["expected-sha256"],
    expr("steps.opts.outputs.pre-sandbox-script-sha256"),
  );

  for (const [file, controlJob] of [
    ["ad-hoc-agent.yml", "resolve-ad-hoc"],
    ["implement-work-item.yml", "select-work-slot"],
  ]) {
    const job = readWf(file).jobs[controlJob];
    const checkout = job.steps.find(({ uses }) =>
      String(uses ?? "").startsWith("actions/checkout@"),
    );
    assert.equal(
      checkout?.with?.ref,
      expr("github.event.repository.default_branch"),
      `${file}#${controlJob} must explicitly check out default_branch`,
    );
    assert.equal(
      job.outputs["pre-sandbox-command"],
      expr("steps.config.outputs.setup-pre-sandbox-command"),
      `${file} must source pre-sandbox-command strictly from steps.config.outputs (never caller options-json)`,
    );
    assert.equal(
      job.outputs["pre-sandbox-script-sha256"],
      expr("steps.config.outputs.setup-pre-sandbox-script-sha256"),
      `${file} must pin pre-sandbox-script-sha256 strictly from steps.config.outputs`,
    );
    assert.equal(
      job.outputs["install-playwright"],
      expr("steps.config.outputs.setup-install-playwright || 'false'"),
      `${file} must source install-playwright strictly from steps.config.outputs (never caller options-json)`,
    );
  }
});
