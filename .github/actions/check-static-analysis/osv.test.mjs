import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

function createFakeOsvBin(logFile) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-osv-bin-"));
  writePinnedTool(
    binDir,
    "osv-scanner",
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
  );
  return binDir;
}

function createGitFixture(files) {
  const { dir, gitEnv } = initFixtureRepo(files);
  const logFile = path.join(dir, ".osv-invocations.log");
  const binDir = createFakeOsvBin(logFile);
  const env = { ...gitEnv, PATH: `${binDir}:${gitEnv.PATH ?? ""}` };
  const stage = (changes) => {
    for (const [file, content] of Object.entries(changes)) {
      if (content === null) fs.rmSync(path.join(dir, file));
      else fs.writeFileSync(path.join(dir, file), content, "utf8");
    }
    execFileSync("git", ["add", "-A", "--", ...Object.keys(changes)], { cwd: dir, env });
  };
  const scan = (options) =>
    runStaticAnalysisCheck({ tool: "osv-scanner", rootDir: dir, mode: "auto", env, ...options });
  const readInvocations = () =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
      : [];
  const resetInvocations = () => fs.rmSync(logFile, { force: true });
  const cleanup = () => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  };
  return { dir, stage, scan, readInvocations, resetInvocations, cleanup };
}

test("osv-scanner auto mode skips base scan when no lockfiles changed and emits advisory-only findings", () => {
  const fixture = createGitFixture({
    "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n",
    "README.md": "# initial\n",
  });
  try {
    fixture.stage({ "README.md": "# updated docs only\n" });

    const result = fixture.scan({ baseRef: "main" });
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
    fixture.stage({
      "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\nsafe-pkg==2.0.0\n",
    });

    const unchangedCount = fixture.scan({ baseRef: "main" });
    assert.equal(unchangedCount.ok, true);
    assert.equal(unchangedCount.blockingFindings.length, 0);
    assert.equal(unchangedCount.advisoryFindings.length, 2);
    assert.equal(
      fixture.readInvocations().length,
      2,
      "must compare HEAD against base when a lockfile changed",
    );

    fixture.resetInvocations();
    fixture.stage({
      "requirements.txt":
        "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\nvuln-cryptography==1.0.0#GHSA-4444-5555-6666\n",
    });

    const regressed = fixture.scan({ baseRef: "main" });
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
  const addedFixture = createGitFixture({ "README.md": "# no lockfiles on base\n" });
  try {
    addedFixture.stage({ "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n" });

    const added = addedFixture.scan({ baseRef: "main" });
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
    ceilingFixture.stage({ "README.md": "# docs only\n" });

    const exceeded = ceilingFixture.scan({ baseRef: "main" });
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
    const withBase = fixture.scan({ mode: "enforcing", baseRef: "main" });
    assert.equal(withBase.ok, false);
    assert.equal(withBase.blockingFindings.length, 1);
    assert.equal(withBase.advisoryFindings.length, 0);
    assert.equal(fixture.readInvocations().length, 1);

    fixture.resetInvocations();
    const withoutBase = fixture.scan({ mode: "enforcing" });
    assert.equal(withoutBase.ok, false);
    assert.equal(withoutBase.blockingFindings.length, 1);
    assert.equal(withoutBase.advisoryFindings.length, 0);
    assert.equal(fixture.readInvocations().length, 1);

    fixture.resetInvocations();
    const autoWithoutBase = fixture.scan();
    assert.equal(autoWithoutBase.ok, true);
    assert.equal(autoWithoutBase.blockingFindings.length, 0);
    assert.equal(autoWithoutBase.advisoryFindings.length, 1);
    assert.equal(fixture.readInvocations().length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("osv-scanner auto mode blocks a new finding on a go.mod with no other lockfile", () => {
  const { dir, scan, cleanup } = createGitFixture({ "go.mod": "module example.com/demo\n" });
  try {
    fs.appendFileSync(path.join(dir, "go.mod"), "vuln-go#GO-2026-0001\n");
    const result = scan({ baseRef: "HEAD" });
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
  const { stage, scan, cleanup } = createGitFixture(baseFiles);
  try {
    stage(changedFiles);
    return scan({ mode, baseRef: "HEAD" });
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
      const { stage, scan, cleanup } = createGitFixture({ "requirements.txt": "safe==1.0.0\n" });
      t.after(cleanup);
      stage({ [file]: content, "requirements.txt": "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n" });
      const together = scan({ mode, baseRef: "HEAD" });
      assert.deepEqual(
        together.blockingFindings.map((item) => [item.file, item.code]),
        [["requirements.txt", "GHSA-1111-2222-3333"]],
      );

      stage({ "requirements.txt": "safe==1.0.0\n" });
      assert.equal(scan({ mode, baseRef: "HEAD" }).ok, true, `${file} merges alone`);
    });
  }
}

for (const mode of ["auto", "enforcing"]) {
  test(`osv-scanner ${mode} mode lets a change ignore a vulnerability that the base branch has, and no other`, (t) => {
    const OLD = "vuln-urllib3==1.0.0#GHSA-1111-2222-3333\n";
    const NEW = "vuln-other==1.0.0#GHSA-4444-5555-6666\n";
    const ignoring = (...ids) => ids.map((id) => `[[IgnoredVulns]]\nid = "${id}"\n`).join("");
    const { stage, scan, cleanup } = createGitFixture({ "requirements.txt": OLD });
    t.after(cleanup);
    const judge = (files) => {
      stage(files);
      return scan({ mode, baseRef: "HEAD" });
    };
    const alone = judge({ "osv-scanner.toml": ignoring("GHSA-1111-2222-3333") });
    assert.deepEqual(alone.blockingFindings, []);
    assert.equal(alone.ok, true);

    const withNew = judge({
      "osv-scanner.toml": ignoring("GHSA-1111-2222-3333", "GHSA-4444-5555-6666"),
      "requirements.txt": `${OLD}${NEW}`,
    });
    assert.deepEqual(
      withNew.blockingFindings.map(({ code }) => code),
      ["GHSA-4444-5555-6666"],
    );
  });
}

test("the real osv-scanner blocks a planted vulnerable version and not the version that fixes it", () => {
  const lockWith = (version) =>
    JSON.stringify({
      name: "demo",
      lockfileVersion: 3,
      packages: { "node_modules/lodash": { version } },
    });
  const { dir, gitEnv } = initFixtureRepo({ "README.md": "# demo\n" });
  const blockedCodes = (version) => {
    fs.writeFileSync(path.join(dir, "package-lock.json"), lockWith(version));
    execFileSync("git", ["add", "package-lock.json"], { cwd: dir, env: gitEnv });
    return runStaticAnalysisCheck({
      tool: "osv-scanner",
      rootDir: dir,
      mode: "enforcing",
      env: gitEnv,
    }).blockingFindings.map(({ code }) => code);
  };
  const COMMAND_INJECTION = "GHSA-35jh-r3h4-6jhm";
  assert.ok(blockedCodes("4.17.20").includes(COMMAND_INJECTION));
  assert.ok(!blockedCodes("4.17.21").includes(COMMAND_INJECTION));
});
