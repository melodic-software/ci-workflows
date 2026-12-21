import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  resolvePolicyRatchetsEngine,
  runPolicyRatchetsWithStandards,
} from "./run.mjs";

const RUN_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "run.mjs",
);
const ACTION_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "action.yml",
);

const EMPTY_GIT_CONFIG = path.join(
  os.tmpdir(),
  `policy-ratchets-delegation-gitconfig-${String(process.pid)}`,
);

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

function gitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
}

function git(cwd, args) {
  execFileSync("git", args, { cwd, env: gitEnv(), stdio: "ignore" });
}

function writeFakeStandards(root) {
  const dir = path.join(root, "components", "policy-ratchets");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "check-policy-ratchets.mjs"),
    [
      "export function collectGitBinaryPaths() {",
      "  return new Set();",
      "}",
      "export function evaluatePolicyRatchets(input) {",
      "  const bidiFixtures = (input.bidiFiles ?? []).filter((f) =>",
      "    f.path.startsWith('.github/') && f.path.includes('/fixtures/') && f.content.includes('\\u202E'),",
      "  );",
      "  const blockingFindings = bidiFixtures.map((f) => ({",
      "    rule: 'bidi-unicode',",
      "    file: f.path,",
      "    line: 1,",
      "    severity: 'error',",
      "    message: 'standards-engine-detected-bidi',",
      "  }));",
      "  const maxParams = input.ratchets?.maxParams ?? 5;",
      "  for (const f of input.files ?? []) {",
      "    if (f.content.includes('function tooMany(') && maxParams < 4) {",
      "      blockingFindings.push({",
      "        rule: 'max-params',",
      "        file: f.path,",
      "        line: 1,",
      "        severity: 'error',",
      "        message: 'Function tooMany has 4 parameters (max ' + String(maxParams) + ')',",
      "      });",
      "    }",
      "  }",
      "  return {",
      "    ok: blockingFindings.length === 0,",
      "    mode: input.mode ?? 'auto',",
      "    blockingFindings,",
      "    advisoryFindings: [],",
      "    mutationReport: { status: 'absent', survived: 0, killed: 0, findings: [] },",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
}

test("check-policy-ratchets action.yml declares standards-ref and download-standards step", () => {
  const raw = fs.readFileSync(ACTION_FILE, "utf8");
  assert.match(raw, /^ {2}standards-ref:/mu);
  assert.match(raw, /uses: \$\/\.github\/actions\/download-standards/u);
  assert.match(
    raw,
    /STANDARDS_DIR: \$\{\{ steps\.standards\.outputs\.path \}\}/u,
  );
});

test("resolvePolicyRatchetsEngine delegates to standards when CLI exists and falls back to automation-core when absent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-standards-"));
  try {
    const fallback = await resolvePolicyRatchetsEngine(dir);
    assert.equal(fallback.source, "automation-core");

    writeFakeStandards(dir);
    const delegated = await resolvePolicyRatchetsEngine(dir);
    assert.equal(delegated.source, "standards");
    assert.ok(
      delegated.cliPath.endsWith(
        path.join("components", "policy-ratchets", "check-policy-ratchets.mjs"),
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("standards delegation preserves ratchet-config anti-tampering, .github/{workflows,actions} fixtures BiDi scanning, GITHUB_OUTPUT, and GITHUB_STEP_SUMMARY", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "policy-delegate-"));
  const repoDir = path.join(tmp, "repo");
  const standardsDir = path.join(tmp, "standards");
  const githubOutput = path.join(tmp, "github.out");
  const githubSummary = path.join(tmp, "github.summary");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".github", "actions", "sample", "fixtures"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(repoDir, ".github", "workflows", "fixtures"), {
    recursive: true,
  });
  fs.mkdirSync(
    path.join(repoDir, ".github", "scripts", "pr-pipeline", "fixtures"),
    { recursive: true },
  );
  fs.writeFileSync(githubOutput, "", "utf8");
  fs.writeFileSync(githubSummary, "", "utf8");
  writeFakeStandards(standardsDir);

  try {
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(
      path.join(repoDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { ratchets: { maxParams: 3, bidiUnicode: "error" } },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "app.mjs"),
      "export function ok(a, b) { return a + b; }\n",
      "utf8",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "base"]);
    git(repoDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    fs.writeFileSync(
      path.join(repoDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { ratchets: { maxParams: 9, bidiUnicode: "error" } },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "app.mjs"),
      "export function tooMany(a, b, c, d) { return a + b + c + d; }\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".github", "actions", "sample", "fixtures", "bad.txt"),
      "bad \u202E fixture\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".github", "workflows", "fixtures", "bad.txt"),
      "bad \u202E workflow fixture\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(
        repoDir,
        ".github",
        "scripts",
        "pr-pipeline",
        "fixtures",
        "captured.json",
      ),
      '{"body":"captured \u202E fixture"}\n',
      "utf8",
    );
    git(repoDir, ["add", "-A"]);

    const direct = await runPolicyRatchetsWithStandards({
      rootDir: repoDir,
      baseRef: "main",
      mode: "enforcing",
      standardsDir,
    });
    assert.equal(direct.engineSource, "standards");
    assert.equal(direct.ok, false);
    assert.ok(
      direct.blockingFindings.some((f) => f.rule === "max-params"),
      "base-ref anti-tampering blocks loosened maxParams even when head raises limit",
    );
    assert.ok(
      direct.blockingFindings.some(
        (f) =>
          f.file === ".github/actions/sample/fixtures/bad.txt" &&
          f.rule === "bidi-unicode",
      ),
      "standards engine receives .github/actions/**/fixtures files for BiDi scanning",
    );
    assert.ok(
      direct.blockingFindings.some(
        (f) =>
          f.file === ".github/workflows/fixtures/bad.txt" &&
          f.rule === "bidi-unicode",
      ),
      "standards engine receives .github/workflows/**/fixtures files for BiDi scanning",
    );
    assert.equal(
      direct.blockingFindings.some(
        (f) => f.file === ".github/scripts/pr-pipeline/fixtures/captured.json",
      ),
      false,
      "standards engine skips .github/scripts/**/fixtures files",
    );
    assert.ok(direct.summaryMarkdown.length > 0);

    const cli = spawnSync(process.execPath, [RUN_SCRIPT], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_WORKSPACE: repoDir,
        BASE_REF: "main",
        POLICY_RATCHETS_MODE: "enforcing",
        STANDARDS_DIR: standardsDir,
        GITHUB_OUTPUT: githubOutput,
        GITHUB_STEP_SUMMARY: githubSummary,
      },
    });
    assert.equal(cli.status, 1, `${cli.stdout}${cli.stderr}`);
    assert.match(fs.readFileSync(githubOutput, "utf8"), /^outcome=failure$/mu);
    assert.match(
      fs.readFileSync(githubOutput, "utf8"),
      /^config-source=refs\/remotes\/origin\/main:automation\.json$/mu,
    );
    assert.ok(fs.readFileSync(githubSummary, "utf8").trim().length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
