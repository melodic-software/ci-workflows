import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { runEcosystemRadar } from "./run.mjs";

const { makeTemporaryDirectory } = tempDirs;

function makeStandardsWithRadar(payload) {
  const dir = makeTemporaryDirectory("ecosystem-radar-std-");
  const entry = path.join(dir, "components", "ecosystem-radar", "check-ecosystem-radar.mjs");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, `process.stdout.write(${JSON.stringify(JSON.stringify(payload))});\n`);
  return dir;
}

test("skips cleanly when ecosystem-radar component is not yet present", () => {
  const dir = makeTemporaryDirectory("ecosystem-radar-empty-");
  const result = runEcosystemRadar({
    standardsRoot: dir,
    dryRun: false,
    repository: "org/repo",
  });
  assert.equal(result.skipped, true);
  assert.equal(result.hasFindings, false);
  assert.equal(result.issueNumber, "");
});

test("does not open an issue when hasFindings is false", () => {
  const dir = makeStandardsWithRadar({
    hasFindings: false,
    findings: [],
    markdown: "All clear.",
  });
  const calls = [];
  const result = runEcosystemRadar({
    standardsRoot: dir,
    dryRun: false,
    repository: "melodic-software/ci-workflows",
    run: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === process.execPath) {
        return {
          status: 0,
          stdout: JSON.stringify({
            hasFindings: false,
            findings: [],
            markdown: "All clear.",
          }),
          stderr: "",
        };
      }
      throw new Error("gh should not be called when hasFindings is false");
    },
  });
  assert.equal(result.hasFindings, false);
  assert.equal(result.issueNumber, "");
  assert.equal(calls.length, 1);
});

test("creates a new tracking issue when findings fire and none is open", () => {
  const dir = makeStandardsWithRadar({
    hasFindings: true,
    findings: [{ tool: "node" }],
  });
  const ghCalls = [];
  const result = runEcosystemRadar({
    standardsRoot: dir,
    dryRun: false,
    repository: "melodic-software/ci-workflows",
    now: new Date("2026-10-01T09:00:00Z"),
    run: (cmd, args) => {
      if (cmd === process.execPath) {
        return {
          status: 0,
          stdout: JSON.stringify({
            hasFindings: true,
            findings: [{ tool: "node", signal: "eol", message: "Node 24 EOL soon" }],
            markdown: "- **node**: EOL approaching",
          }),
          stderr: "",
        };
      }
      ghCalls.push(args);
      if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
      if (args[1] === "create") {
        return {
          status: 0,
          stdout: "https://github.com/melodic-software/ci-workflows/issues/4200\n",
          stderr: "",
        };
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    },
  });
  assert.equal(result.hasFindings, true);
  assert.equal(result.issueNumber, "4200");
  assert.equal(ghCalls.length, 2);
  assert.ok(ghCalls[1].includes("Quarterly Ecosystem & Tooling Radar (2026-Q4)"));
});

test("updates existing rollup issue when marker matches, and respects dryRun", () => {
  const dir = makeStandardsWithRadar({
    hasFindings: true,
    findings: [{ tool: "biome" }],
  });
  const dryResult = runEcosystemRadar({
    standardsRoot: dir,
    dryRun: true,
    repository: "melodic-software/ci-workflows",
    run: (cmd) => {
      if (cmd === process.execPath) {
        return {
          status: 0,
          stdout: JSON.stringify({
            hasFindings: true,
            findings: [{ tool: "biome" }],
          }),
          stderr: "",
        };
      }
      throw new Error("gh must not run during dryRun");
    },
  });
  assert.equal(dryResult.hasFindings, true);
  assert.equal(dryResult.issueNumber, "");

  const edited = [];
  const liveResult = runEcosystemRadar({
    standardsRoot: dir,
    dryRun: false,
    repository: "melodic-software/ci-workflows",
    run: (cmd, args) => {
      if (cmd === process.execPath) {
        return {
          status: 0,
          stdout: JSON.stringify({
            hasFindings: true,
            findings: [{ tool: "biome" }],
          }),
          stderr: "",
        };
      }
      if (args[1] === "list") {
        assert.ok(args.includes("--author"), "gh issue list must filter by automation author");
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              number: 99,
              author: { login: "outside-attacker" },
              body: "<!-- ecosystem-radar-rollup -->\nhijack attempt",
            },
            {
              number: 77,
              author: { login: "app/github-actions" },
              body: "<!-- ecosystem-radar-rollup -->\nold",
            },
          ]),
          stderr: "",
        };
      }
      if (args[1] === "edit") {
        edited.push(args);
        return { status: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    },
  });
  assert.equal(liveResult.issueNumber, "77");
  assert.equal(edited.length, 1);
  assert.equal(edited[0][2], "77");
});

test("ignores outsider issues carrying the rollup marker and creates a fresh tracking issue", () => {
  const dir = makeStandardsWithRadar({ hasFindings: true, findings: [{ tool: "biome" }] });
  const created = [];
  const result = runEcosystemRadar({
    standardsRoot: dir,
    dryRun: false,
    repository: "melodic-software/ci-workflows",
    run: (cmd, args) => {
      if (cmd === process.execPath) {
        return {
          status: 0,
          stdout: JSON.stringify({ hasFindings: true, findings: [{ tool: "biome" }] }),
          stderr: "",
        };
      }
      if (args[1] === "list") {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              number: 99,
              author: { login: "outside-attacker" },
              body: "<!-- ecosystem-radar-rollup -->\nhijack attempt",
            },
          ]),
          stderr: "",
        };
      }
      if (args[1] === "create") {
        created.push(args);
        return {
          status: 0,
          stdout: "https://github.com/melodic-software/ci-workflows/issues/101\n",
          stderr: "",
        };
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    },
  });
  assert.equal(result.issueNumber, "101");
  assert.equal(created.length, 1);
});

test("each failed command stops the run and names what it printed", () => {
  const standardsRoot = makeStandardsWithRadar({});
  const issue = {
    number: 77,
    author: { login: "app/github-actions" },
    body: "<!-- ecosystem-radar-rollup -->",
  };
  const runWith = (failing, failure, openIssues = []) => {
    const outputs = {
      scan: JSON.stringify({ hasFindings: true, markdown: "- finding" }),
      list: JSON.stringify(openIssues),
    };
    return () =>
      runEcosystemRadar({
        standardsRoot,
        repository: "melodic-software/ci-workflows",
        run: (cmd, args) => {
          const step = cmd === process.execPath ? "scan" : args[1];
          return step === failing ? failure : { status: 0, stdout: outputs[step], stderr: "" };
        },
      });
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
  assert.throws(runWith("create", { status: null }), {
    message: "gh issue create failed: ",
  });
});
