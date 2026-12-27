import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runPreSandboxSetup } from "./run.mjs";

function makeWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pre-sandbox-setup-"));
}

test("runPreSandboxSetup runs repo-local script with scrubbed zero-token env and no shell interpolation", (t) => {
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
  fs.writeFileSync(
    path.join(cwd, "scripts", "bootstrap.mjs"),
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
    stage: "work-implementation",
  });
  assert.equal(fs.readFileSync(marker, "utf8"), "--mode=fast");

  runPreSandboxSetup({
    cwd,
    command: "./scripts/direct.sh ok",
    stage: "ad-hoc",
  });
  assert.equal(fs.readFileSync(marker, "utf8"), "ok");
});

test("runPreSandboxSetup refuses PR-head stages, untrusted overrides, symlinks, missing files, and invalid commands", (t) => {
  const cwd = makeWorkspace();
  const outsideDir = makeWorkspace();
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const validScript = path.join(cwd, "public-parts");
  fs.writeFileSync(validScript, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });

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
        stage: "ad-hoc",
        trustedPromptsOnly: "false",
      }),
    /trusted-prompts-only=true/u,
  );

  assert.throws(
    () =>
      runPreSandboxSetup({
        cwd,
        command: "bash linked.sh",
        stage: "ad-hoc",
      }),
    /refuses symlink/u,
  );

  assert.throws(
    () =>
      runPreSandboxSetup({
        cwd,
        command: "bash does-not-exist.sh",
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
          stage: "ad-hoc",
        }),
      /failed validation/u,
    );
  }

  const noop = runPreSandboxSetup({ cwd, command: "", stage: "code-review" });
  assert.deepEqual(noop, { executed: false, status: 0 });
});
