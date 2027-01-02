import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { runEcosystemRadar } from "./run.mjs";
import "#scripts/use-text-rules-fixture.cjs";

const { makeTemporaryDirectory } = tempDirs;

const REPOSITORY = "melodic-software/ci-workflows";
const OUTSIDER_ISSUE = {
  number: 99,
  author: { login: "outside-attacker" },
  body: "<!-- ecosystem-radar-rollup -->\nhijack attempt",
};

function makeStandardsWithRadar() {
  const dir = makeTemporaryDirectory("ecosystem-radar-std-");
  const entry = path.join(dir, "components", "ecosystem-radar", "check-ecosystem-radar.mjs");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "");
  fs.cpSync(process.env.STANDARDS_DIR, dir, { recursive: true });
  return dir;
}

const succeeds = (stdout) => ({ status: 0, stdout, stderr: "" });
const prints = (value) => succeeds(JSON.stringify(value));

function fakeRun(results) {
  const calls = [];
  const ghCalls = [];
  const bodies = [];
  const run = (cmd, args) => {
    calls.push([cmd, args]);
    const bodyFile = args[args.indexOf("--body-file") + 1];
    if (args.includes("--body-file")) bodies.push(fs.readFileSync(bodyFile, "utf8"));
    const step = cmd === process.execPath ? "scan" : args[1];
    if (step !== "scan") ghCalls.push(args);
    if (!Object.hasOwn(results, step)) throw new Error(`unexpected gh args: ${args.join(" ")}`);
    return results[step];
  };
  return { run, calls, ghCalls, bodies };
}

test("fails when standardsRoot is given without check-ecosystem-radar.mjs, and skips when standardsRoot is omitted", () => {
  const dir = makeTemporaryDirectory("ecosystem-radar-empty-");
  assert.throws(
    () => runEcosystemRadar({ standardsRoot: dir, dryRun: false, repository: "org/repo" }),
    /components\/ecosystem-radar\/check-ecosystem-radar\.mjs/u,
  );
  const result = runEcosystemRadar({ standardsRoot: "", dryRun: false, repository: "org/repo" });
  assert.equal(result.skipped, true);
  assert.equal(result.hasFindings, false);
  assert.equal(result.issueNumber, "");
});

test("does not open an issue when hasFindings is false", () => {
  const { run, calls } = fakeRun({
    scan: prints({ hasFindings: false, findings: [], markdown: "All clear." }),
  });
  const result = runEcosystemRadar({
    standardsRoot: makeStandardsWithRadar(),
    dryRun: false,
    repository: REPOSITORY,
    run,
  });
  assert.equal(result.hasFindings, false);
  assert.equal(result.issueNumber, "");
  assert.equal(calls.length, 1);
});

test("creates a new tracking issue when findings fire and none is open", () => {
  const { run, ghCalls, bodies } = fakeRun({
    scan: prints({
      hasFindings: true,
      findings: [{ tool: "node", signal: "eol", message: "Node 24 EOL soon" }],
      markdown: "# Quarterly Ecosystem & Tooling Radar\n\n- **node**: EOL approaching",
    }),
    list: prints([]),
    create: succeeds("https://github.com/melodic-software/ci-workflows/issues/4200\n"),
  });
  const result = runEcosystemRadar({
    standardsRoot: makeStandardsWithRadar(),
    dryRun: false,
    repository: REPOSITORY,
    now: new Date("2026-10-01T09:00:00Z"),
    run,
  });
  assert.equal(result.hasFindings, true);
  assert.equal(result.issueNumber, "4200");
  assert.equal(ghCalls.length, 2);
  assert.ok(ghCalls[1].includes("Quarterly Ecosystem & Tooling Radar (2026-Q4)"));
  assert.match(
    bodies[0],
    /^<!-- ecosystem-radar-rollup -->\n\n## Summary\n\nEach tool .+\n\n## Motivation\n\nWithout /u,
  );
  assert.match(bodies[0], /\n\n## Context\n\n- \*\*node\*\*: EOL approaching\n$/u);
});

test("updates existing rollup issue when marker matches, and respects dryRun", () => {
  const standardsRoot = makeStandardsWithRadar();
  const scan = prints({ hasFindings: true, findings: [{ tool: "biome" }] });
  const dryResult = runEcosystemRadar({
    standardsRoot,
    dryRun: true,
    repository: REPOSITORY,
    run: fakeRun({ scan }).run,
  });
  assert.equal(dryResult.hasFindings, true);
  assert.equal(dryResult.issueNumber, "");

  const { run, ghCalls } = fakeRun({
    scan,
    list: prints([
      OUTSIDER_ISSUE,
      {
        number: 77,
        author: { login: "app/github-actions" },
        body: "<!-- ecosystem-radar-rollup -->\nold",
      },
    ]),
    edit: succeeds(""),
  });
  const liveResult = runEcosystemRadar({
    standardsRoot,
    dryRun: false,
    repository: REPOSITORY,
    run,
  });
  assert.equal(liveResult.issueNumber, "77");
  const [listed, ...edited] = ghCalls;
  assert.equal(listed[1], "list");
  assert.ok(listed.includes("--author"), "gh issue list must filter by automation author");
  assert.equal(edited.length, 1);
  assert.equal(edited[0][1], "edit");
  assert.equal(edited[0][2], "77");
});

test("ignores outsider issues carrying the rollup marker and creates a fresh tracking issue", () => {
  const { run, ghCalls } = fakeRun({
    scan: prints({ hasFindings: true, findings: [{ tool: "biome" }] }),
    list: prints([OUTSIDER_ISSUE]),
    create: succeeds("https://github.com/melodic-software/ci-workflows/issues/101\n"),
  });
  const result = runEcosystemRadar({
    standardsRoot: makeStandardsWithRadar(),
    dryRun: false,
    repository: REPOSITORY,
    run,
  });
  assert.equal(result.issueNumber, "101");
  assert.equal(ghCalls.filter(([, step]) => step === "create").length, 1);
});

test("each failed command stops the run and names what it printed", () => {
  const standardsRoot = makeStandardsWithRadar();
  const issue = {
    number: 77,
    author: { login: "app/github-actions" },
    body: "<!-- ecosystem-radar-rollup -->",
  };
  const runWith = (failing, failure, openIssues = []) => {
    const { run } = fakeRun({
      scan: prints({ hasFindings: true, markdown: "- finding" }),
      list: prints(openIssues),
      [failing]: failure,
    });
    return () => runEcosystemRadar({ standardsRoot, repository: REPOSITORY, run });
  };
  assert.throws(runWith("scan", { status: 2, stdout: "out", stderr: " scan broke \n" }), {
    message: "check-ecosystem-radar.mjs exited 2: scan broke",
  });
  assert.throws(runWith("list", { status: 1, stdout: " only stdout \n", stderr: "" }), {
    message: "gh issue list failed: only stdout",
  });
  assert.throws(runWith("edit", { status: 1, stdout: "", stderr: "no access\n" }, [issue]), {
    message: "gh issue edit #77 failed: no access",
  });
  assert.throws(runWith("create", { status: null }), { message: "gh issue create failed: " });
});
