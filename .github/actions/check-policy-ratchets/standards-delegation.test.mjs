import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadRatchetEngine } from "./run.mjs";
import {
  git,
  ratchetConfig,
  runPolicyRatchets,
  standardsDir,
  withRepo,
} from "./test-repo.mjs";

const RUN_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "run.mjs",
);
const ACTION_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "action.yml",
);

test("check-policy-ratchets action.yml declares standards-ref and download-standards step", () => {
  const raw = fs.readFileSync(ACTION_FILE, "utf8");
  assert.match(raw, /^ {2}standards-ref:/mu);
  assert.match(raw, /uses: \$\/\.github\/actions\/download-standards/u);
  assert.match(
    raw,
    /STANDARDS_DIR: \$\{\{ steps\.standards\.outputs\.path \}\}/u,
  );
});

test("a standards checkout without the engine fails the check and records the failure", async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "policy-standards-"));
  const engineModules = ["check-policy-ratchets.mjs", "lib/code-scanners.mjs"];
  const partial = path.join(empty, "partial");
  const partialEngine = path.join(partial, "components", "policy-ratchets");
  fs.mkdirSync(partialEngine, { recursive: true });
  fs.writeFileSync(path.join(partialEngine, engineModules[0]), "");
  try {
    for (const [root, reason] of [
      [undefined, /STANDARDS_DIR is not set/u],
      [" ", /STANDARDS_DIR is not set/u],
      [empty, /check-policy-ratchets\.mjs does not exist/u],
      [partial, /code-scanners\.mjs does not exist/u],
    ]) {
      await assert.rejects(() => loadRatchetEngine(root), reason);
    }
    withRepo(
      { "automation.json": ratchetConfig({}) },
      { "src/a.mjs": "export const a = 1;\n" },
      (dir) => {
        const output = path.join(empty, "github.out");
        for (const root of ["", empty]) {
          fs.writeFileSync(output, "");
          const { status, stderr } = spawnSync(process.execPath, [RUN_SCRIPT], {
            encoding: "utf8",
            env: {
              ...process.env,
              GITHUB_WORKSPACE: dir,
              BASE_REF: "main",
              STANDARDS_DIR: root,
              GITHUB_OUTPUT: output,
            },
          });
          assert.equal(status, 1, stderr);
          assert.match(stderr, /the engine cannot be read: /u);
          assert.equal(fs.readFileSync(output, "utf8"), "outcome=failure\n");
        }
      },
    );
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test("standards delegation preserves ratchet-config anti-tampering, .github/{workflows,actions} fixtures BiDi scanning, GITHUB_OUTPUT, and GITHUB_STEP_SUMMARY", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "policy-delegate-"));
  const repoDir = path.join(tmp, "repo");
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

    const direct = runPolicyRatchets({
      rootDir: repoDir,
      baseRef: "main",
      mode: "enforcing",
    });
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
