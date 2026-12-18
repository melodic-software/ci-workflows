import assert from "node:assert/strict";
import test from "node:test";

import { runDependabotPolicy } from "./run.ts";

test("runDependabotPolicy resolves policy, installs component deps, and invokes dependabot-policy.mjs", () => {
  const calls: Array<readonly string[]> = [];
  const policyPath =
    "/tmp/standards/abc/components/dependabot-policy/policy.json";
  const rc = runDependabotPolicy(
    {
      ROOT: "/repo",
      CONFIG: ".github/dependabot-policy.json",
      DEPENDABOT: ".github/dependabot.yml",
    },
    {
      actionDir: "/actions/check-dependabot-policy",
      nodePath: "node",
      existsSync: (p) =>
        p ===
        "/tmp/standards/abc/components/dependabot-policy/dependabot-policy.mjs",
      spawn: (command, args) => {
        calls.push([command, ...args]);
        if (command === "bash") {
          return { status: 0, stdout: `${policyPath}\n`, stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      writeStderr: () => {},
    },
  );
  assert.equal(rc, 0);
  assert.deepEqual(calls, [
    ["bash", "/actions/check-dependabot-policy/policy.sh"],
    [
      "npm",
      "ci",
      "--prefix",
      "/tmp/standards/abc/components/runner-policy",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    [
      "npm",
      "ci",
      "--prefix",
      "/tmp/standards/abc/components/dependabot-policy",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    [
      "node",
      "/tmp/standards/abc/components/dependabot-policy/dependabot-policy.mjs",
      "--root",
      "/repo",
      "--policy",
      policyPath,
      "--config",
      ".github/dependabot-policy.json",
      "--dependabot",
      ".github/dependabot.yml",
    ],
  ]);
});

test("runDependabotPolicy exits 2 when policy.sh fails or analyzer is absent", () => {
  assert.equal(
    runDependabotPolicy(
      {},
      {
        spawn: () => ({ status: 1, stdout: "", stderr: "fail\n" }),
        writeStderr: () => {},
      },
    ),
    2,
  );
  const stderr: string[] = [];
  assert.equal(
    runDependabotPolicy(
      {},
      {
        existsSync: () => false,
        spawn: () => ({
          status: 0,
          stdout: "/tmp/s/components/dependabot-policy/policy.json\n",
          stderr: "",
        }),
        writeStderr: (chunk) => stderr.push(chunk),
      },
    ),
    2,
  );
  assert.match(
    stderr.join(""),
    /standards checkout missing components\/dependabot-policy\/dependabot-policy\.mjs/u,
  );
});
