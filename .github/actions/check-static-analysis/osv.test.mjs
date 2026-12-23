import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { runStaticAnalysisCheck } from "./run.mjs";

const EMPTY_GIT_CONFIG = path.join(
  os.tmpdir(),
  `sa-osv-gitconfig-${String(process.pid)}`,
);

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

/**
 * Create a fake `osv-scanner` binary that logs every invocation and reports
 * synthetic OSV advisories for any `requirements*.txt` or `go.mod` lines starting with `vuln-`.
 * @param {string} logFile
 */
function createFakeOsvBin(logFile) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-osv-bin-"));
  const fakeOsv = path.join(binDir, "osv-scanner");
  fs.writeFileSync(
    fakeOsv,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const cwd = process.cwd();
fs.appendFileSync(${JSON.stringify(logFile)}, cwd + "\\n", "utf8");

const outArg = process.argv.find((arg) => arg.startsWith("--output-file="));
const outFile = outArg ? outArg.slice("--output-file=".length) : "";

const results = [];
let readableLines = 0;
const textIn = (dir, name) => {
  const file = path.join(dir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
};
function walk(dir) {
  const ignoredVulns = textIn(dir, "osv-scanner.toml");
  const ignoredFiles = textIn(dir, ".gitignore").split("\\n");
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || ignoredFiles.includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (/^(?:requirements[^/]*\\.txt|go\\.mod)$/u.test(entry.name)) {
      const content = fs
        .readFileSync(full, "utf8")
        .split(/\\r?\\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      if (content.includes("(((")) {
        console.error(
          "Error during extraction: (extracting as go/gomod) " +
            full.slice(1) +
            ": could not extract: " + full.slice(1) + ":1: syntax error",
        );
        continue;
      }
      readableLines += content.length;
      const lines = content.filter(
        (line) =>
          line.startsWith("vuln-") && !ignoredVulns.includes(line.split("#")[1]),
      );
      if (lines.length > 0) {
        results.push({
          source: { path: full },
          packages: lines.map((line) => {
            const [name, id = "GHSA-0000-0000-0000"] = line.split("#");
            return {
              package: { name: name.trim() },
              vulnerabilities: [
                { id: id.trim(), summary: "Synthetic vulnerability in " + name.trim() },
              ],
            };
          }),
        });
      }
    }
  }
}
walk(cwd);

if (readableLines === 0) {
  console.error("No package sources found, --help for usage information.");
  process.exit(128);
}
const payload = JSON.stringify({ results });
if (outFile) fs.writeFileSync(outFile, payload, "utf8");
process.exit(results.length > 0 ? 1 : 0);
`,
    { mode: 0o755 },
  );
  return binDir;
}

/**
 * Initialize a minimal git fixture repository with one base commit.
 * @param {Record<string, string>} files
 */
function createGitFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-osv-repo-"));
  const logFile = path.join(dir, ".osv-invocations.log");
  const binDir = createFakeOsvBin(logFile);
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH || ""}`,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir, env });
  execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: dir, env });
  const readInvocations = () =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
      : [];
  const resetInvocations = () => fs.rmSync(logFile, { force: true });
  const cleanup = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  };
  return { dir, env, readInvocations, resetInvocations, cleanup };
}

test("osv-scanner auto mode skips base scan when no lockfiles changed and emits advisory-only findings", () => {
  const fixture = createGitFixture({
    "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n",
    "README.md": "# initial\n",
  });
  try {
    fs.writeFileSync(
      path.join(fixture.dir, "README.md"),
      "# updated docs only\n",
      "utf8",
    );
    execFileSync("git", ["add", "README.md"], {
      cwd: fixture.dir,
      env: fixture.env,
    });

    const result = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: fixture.dir,
      mode: "auto",
      baseRef: "main",
      env: fixture.env,
    });
    assert.equal(result.ok, true);
    assert.equal(result.blockingFindings.length, 0);
    assert.equal(result.advisoryFindings.length, 1);
    assert.equal(result.advisoryFindings[0]?.file, "requirements.txt");
    assert.equal(result.advisoryFindings[0]?.code, "GHSA-1111-2222-3333");
    assert.equal(
      fixture.readInvocations().length,
      1,
      "must invoke osv-scanner only once (HEAD) when changedLocks is empty",
    );
  } finally {
    fixture.cleanup();
  }
});

test("osv-scanner auto mode blocks new CVEs on changed lockfiles and keeps unchanged pre-existing CVEs advisory", () => {
  const fixture = createGitFixture({
    "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n",
    "sub/requirements.txt": "vuln-requests==1.0.0#GHSA-9999-8888-7777\n",
  });
  try {
    fs.writeFileSync(
      path.join(fixture.dir, "requirements.txt"),
      "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\nsafe-pkg==2.0.0\n",
      "utf8",
    );
    execFileSync("git", ["add", "requirements.txt"], {
      cwd: fixture.dir,
      env: fixture.env,
    });

    const unchangedCount = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: fixture.dir,
      mode: "auto",
      baseRef: "main",
      env: fixture.env,
    });
    assert.equal(unchangedCount.ok, true);
    assert.equal(unchangedCount.blockingFindings.length, 0);
    assert.equal(unchangedCount.advisoryFindings.length, 2);
    assert.equal(
      fixture.readInvocations().length,
      2,
      "must compare HEAD against base when a lockfile changed",
    );

    fixture.resetInvocations();
    fs.writeFileSync(
      path.join(fixture.dir, "requirements.txt"),
      "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\nvuln-cryptography==1.0.0#GHSA-4444-5555-6666\n",
      "utf8",
    );
    execFileSync("git", ["add", "requirements.txt"], {
      cwd: fixture.dir,
      env: fixture.env,
    });

    const regressed = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: fixture.dir,
      mode: "auto",
      baseRef: "main",
      env: fixture.env,
    });
    assert.equal(regressed.ok, false);
    assert.deepEqual(
      regressed.blockingFindings.map(({ file, code }) => [file, code]),
      [["requirements.txt", "GHSA-4444-5555-6666"]],
    );
    assert.deepEqual(
      regressed.advisoryFindings.map(({ file, code }) => [file, code]),
      [
        ["requirements.txt", "GHSA-1111-2222-3333"],
        ["sub/requirements.txt", "GHSA-9999-8888-7777"],
      ],
    );
    assert.equal(fixture.readInvocations().length, 2);
  } finally {
    fixture.cleanup();
  }
});

test("osv-scanner auto mode blocks newly added vulnerable lockfiles and honors maxFindings ceiling when no lockfiles changed", () => {
  const addedFixture = createGitFixture({
    "README.md": "# no lockfiles on base\n",
  });
  try {
    fs.writeFileSync(
      path.join(addedFixture.dir, "requirements.txt"),
      "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n",
      "utf8",
    );
    execFileSync("git", ["add", "requirements.txt"], {
      cwd: addedFixture.dir,
      env: addedFixture.env,
    });

    const added = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: addedFixture.dir,
      mode: "auto",
      baseRef: "main",
      env: addedFixture.env,
    });
    assert.equal(added.ok, false);
    assert.equal(added.blockingFindings.length, 1);
    assert.equal(added.blockingFindings[0]?.file, "requirements.txt");
    assert.equal(
      addedFixture.readInvocations().length,
      1,
      "no base lockfiles exist on baseRef so only HEAD is scanned",
    );
  } finally {
    addedFixture.cleanup();
  }

  const ceilingFixture = createGitFixture({
    "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n",
    ".github/static-analysis-ratchets.json": JSON.stringify({
      schemaVersion: 1,
      tools: { "osv-scanner": { maxFindings: 0 } },
    }),
    "README.md": "# initial\n",
  });
  try {
    fs.writeFileSync(
      path.join(ceilingFixture.dir, "README.md"),
      "# docs only\n",
      "utf8",
    );
    execFileSync("git", ["add", "README.md"], {
      cwd: ceilingFixture.dir,
      env: ceilingFixture.env,
    });

    const exceeded = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: ceilingFixture.dir,
      mode: "auto",
      baseRef: "main",
      env: ceilingFixture.env,
    });
    assert.equal(exceeded.ok, false);
    assert.equal(exceeded.blockingFindings.length, 1);
    assert.equal(ceilingFixture.readInvocations().length, 1);
  } finally {
    ceilingFixture.cleanup();
  }
});

test("osv-scanner enforcing mode blocks all findings with or without baseRef and skips base scan", () => {
  const fixture = createGitFixture({
    "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n",
  });
  try {
    const withBase = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: fixture.dir,
      mode: "enforcing",
      baseRef: "main",
      env: fixture.env,
    });
    assert.equal(withBase.ok, false);
    assert.equal(withBase.blockingFindings.length, 1);
    assert.equal(withBase.advisoryFindings.length, 0);
    assert.equal(fixture.readInvocations().length, 1);

    fixture.resetInvocations();
    const withoutBase = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: fixture.dir,
      mode: "enforcing",
      env: fixture.env,
    });
    assert.equal(withoutBase.ok, false);
    assert.equal(withoutBase.blockingFindings.length, 1);
    assert.equal(withoutBase.advisoryFindings.length, 0);
    assert.equal(fixture.readInvocations().length, 1);

    fixture.resetInvocations();
    const autoWithoutBase = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: fixture.dir,
      mode: "auto",
      env: fixture.env,
    });
    assert.equal(autoWithoutBase.ok, true);
    assert.equal(autoWithoutBase.blockingFindings.length, 0);
    assert.equal(autoWithoutBase.advisoryFindings.length, 1);
    assert.equal(fixture.readInvocations().length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("osv-scanner auto mode blocks a new finding on a go.mod with no other lockfile", () => {
  const { dir, env, cleanup } = createGitFixture({
    "go.mod": "module example.com/demo\n",
  });
  try {
    fs.appendFileSync(path.join(dir, "go.mod"), "vuln-go#GO-2026-0001\n");
    const result = runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env,
    });
    assert.equal(result.skipped, false);
    assert.deepEqual(
      result.blockingFindings.map(({ file, code }) => [file, code]),
      [["go.mod", "GO-2026-0001"]],
    );
  } finally {
    cleanup();
  }
});

function osvAfter(baseFiles, changedFiles, mode = "auto") {
  const { dir, env, cleanup } = createGitFixture(baseFiles);
  try {
    for (const [file, content] of Object.entries(changedFiles)) {
      if (content === null) fs.rmSync(path.join(dir, file));
      else fs.writeFileSync(path.join(dir, file), content);
    }
    execFileSync("git", ["add", "-A"], { cwd: dir, env });
    return runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: dir,
      mode,
      baseRef: "HEAD",
      env,
    });
  } finally {
    cleanup();
  }
}

const UNREADABLE = "(((\n";

for (const mode of ["auto", "enforcing"]) {
  test(`osv-scanner ${mode} mode fails on a manifest it cannot read, alone or beside a readable one`, () => {
    const base = { "go.mod": "module example.com/demo\n" };
    const unread = /osv-scanner could not read go\.mod, .*syntax error/u;
    assert.throws(() => osvAfter(base, { "go.mod": UNREADABLE }, mode), unread);
    assert.throws(
      () =>
        osvAfter(
          { ...base, "requirements.txt": "safe-pkg==1.0.0\n" },
          { "go.mod": UNREADABLE },
          mode,
        ),
      unread,
    );
  });

  test(`osv-scanner ${mode} mode passes a manifest without packages`, () => {
    const result = osvAfter(
      { "requirements.txt": "safe-pkg==1.0.0\n" },
      { "requirements.txt": "" },
      mode,
    );
    assert.equal(result.ok, true);
  });
}

test("osv-scanner does not block a change that makes a manifest readable again", () => {
  const vulnerable = "vuln-go#GO-2026-0001\n";
  const result = osvAfter({ "go.mod": UNREADABLE }, { "go.mod": vulnerable });
  assert.equal(result.ok, true);
  assert.equal(result.advisoryFindings.length, 1);
});

test("osv-scanner compares a renamed manifest with its old path", () => {
  const vulnerable = "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n";
  const result = osvAfter(
    { "requirements.txt": vulnerable },
    { "requirements.txt": null, "requirements-dev.txt": vulnerable },
  );
  assert.equal(result.ok, true);
  assert.equal(result.advisoryFindings.length, 1);
});

for (const mode of ["auto", "enforcing"]) {
  for (const [file, content] of [
    ["osv-scanner.toml", '[[IgnoredVulns]]\nid = "GHSA-1111-2222-3333"\n'],
    [".gitignore", "requirements.txt\n"],
  ]) {
    test(`osv-scanner ${mode} mode blocks a new vulnerability that the same change hides with ${file}`, (t) => {
      const fixture = createGitFixture({ "requirements.txt": "safe==1.0.0\n" });
      t.after(fixture.cleanup);
      const write = (name, text) =>
        fs.writeFileSync(path.join(fixture.dir, name), text, "utf8");
      const judge = () => {
        execFileSync("git", ["add", "-A", "--", file, "requirements.txt"], {
          cwd: fixture.dir,
          env: fixture.env,
        });
        return runStaticAnalysisCheck({
          tool: "osv-scanner",
          rootDir: fixture.dir,
          mode,
          baseRef: "HEAD",
          env: fixture.env,
        });
      };
      write(file, content);
      write("requirements.txt", "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n");
      const together = judge();
      assert.deepEqual(
        together.blockingFindings.map((item) => [item.file, item.code]),
        [["requirements.txt", "GHSA-1111-2222-3333"]],
      );

      write("requirements.txt", "safe==1.0.0\n");
      assert.equal(judge().ok, true, `${file} merges alone`);
    });
  }
}

for (const mode of ["auto", "enforcing"]) {
  test(`osv-scanner ${mode} mode lets a change ignore a vulnerability that the base branch has, and no other`, (t) => {
    const OLD = "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n";
    const NEW = "vuln-other==1.0.0#GHSA-4444-5555-6666\n";
    const ignoring = (...ids) =>
      ids.map((id) => `[[IgnoredVulns]]\nid = "${id}"\n`).join("");
    const fixture = createGitFixture({ "requirements.txt": OLD });
    t.after(fixture.cleanup);
    const judge = (files) => {
      for (const [name, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(fixture.dir, name), text, "utf8");
      }
      execFileSync("git", ["add", "--", ...Object.keys(files)], {
        cwd: fixture.dir,
        env: fixture.env,
      });
      return runStaticAnalysisCheck({
        tool: "osv-scanner",
        rootDir: fixture.dir,
        mode,
        baseRef: "HEAD",
        env: fixture.env,
      });
    };
    const alone = judge({
      "osv-scanner.toml": ignoring("GHSA-1111-2222-3333"),
    });
    assert.deepEqual(alone.blockingFindings, []);
    assert.equal(alone.ok, true);

    const withNew = judge({
      "osv-scanner.toml": ignoring(
        "GHSA-1111-2222-3333",
        "GHSA-4444-5555-6666",
      ),
      "requirements.txt": `${OLD}${NEW}`,
    });
    assert.deepEqual(
      withNew.blockingFindings.map(({ code }) => code),
      ["GHSA-4444-5555-6666"],
    );
  });
}
