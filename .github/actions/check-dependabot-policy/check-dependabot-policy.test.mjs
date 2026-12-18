import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const ACTION_YML = new URL("./action.yml", import.meta.url);
const POLICY_FIXTURE = new URL("./fixtures/policy.json", import.meta.url);
const POLICY_SH = new URL("./policy.sh", import.meta.url).pathname;
const NAMES_STANDARDS = "standards_repository: melodic-software/standards\n";
const SYNCED_POLICY = path.join(
  ".github",
  "standards",
  "dependabot-policy",
  "policy.json",
);

const temporaryRoots = [];

test.after(async () => {
  await Promise.all(
    temporaryRoots.map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

async function standardsStandIn() {
  const root = await mkdtemp(
    path.join(tmpdir(), "check-dependabot-policy-standards-"),
  );
  temporaryRoots.push(root);
  const standards = path.join(root, "standards");
  const policy = path.join(
    standards,
    "components",
    "dependabot-policy",
    "policy.json",
  );
  await mkdir(path.dirname(policy), { recursive: true });
  await copyFile(POLICY_FIXTURE, policy);
  const git = (...args) => execFileSync("git", ["-C", standards, ...args]);
  git("-c", "init.defaultBranch=main", "init", "-q");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "s",
  );
  await mkdir(path.join(root, "temp"));
  return {
    PATH: process.env.PATH,
    RUNNER_TEMP: path.join(root, "temp"),
    STANDARDS_REF: "main",
    STANDARDS_URL: `file://${standards}`,
  };
}

async function runPolicySh({ sourceControl = NAMES_STANDARDS, env }) {
  const root = await mkdtemp(path.join(tmpdir(), "check-dependabot-policy-"));
  temporaryRoots.push(root);
  await mkdir(path.dirname(path.join(root, SYNCED_POLICY)), {
    recursive: true,
  });
  await copyFile(POLICY_FIXTURE, path.join(root, SYNCED_POLICY));
  if (sourceControl !== null) {
    await mkdir(path.join(root, "docs", "conventions"), { recursive: true });
    await writeFile(
      path.join(root, "docs", "conventions", "source-control.yaml"),
      sourceControl,
    );
  }
  return spawnSync("bash", [POLICY_SH], {
    encoding: "utf8",
    env: { ...env, ROOT: root },
  });
}

test("action.yml delegates directly to standards dependabot-policy.mjs", async () => {
  const actionSource = await readFile(ACTION_YML, "utf8");
  assert.match(actionSource, /node "\$GITHUB_ACTION_PATH\/run\.ts"/u);
  const runnerSource = await readFile(
    new URL("./run.ts", import.meta.url),
    "utf8",
  );
  assert.match(runnerSource, /"dependabot-policy\.mjs"/u);
  assert.doesNotMatch(actionSource, /check-dependabot-policy\.mjs/u);
  assert.doesNotMatch(runnerSource, /check-dependabot-policy\.mjs/u);
});

test("the action's policy is standards' own at the resolved commit, never the synced copy", async () => {
  const env = await standardsStandIn();
  const result = await runPolicySh({ env });
  assert.equal(result.status, 0, result.stderr);
  const policy = result.stdout.trim();
  assert.match(
    policy,
    /\/ci-workflows-standards\/[0-9a-f]{40}\/components\/dependabot-policy\/policy\.json$/u,
  );
  assert.ok(policy.startsWith(env.RUNNER_TEMP));
});

for (const [label, sourceControl, shown] of [
  ["no source-control.yaml", null, "no standards_repository"],
  [
    "no standards_repository",
    "convention: conventional\n",
    "no standards_repository",
  ],
  [
    "another standards repository",
    "standards_repository: other/standards\n",
    "other/standards",
  ],
]) {
  test(`with ${label}, the action's policy step fails closed (exit 2) and reads no copy`, async () => {
    const env = await standardsStandIn();
    const result = await runPolicySh({ sourceControl, env });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr.trim(),
      `::error::docs/conventions/source-control.yaml names ${shown}, not melodic-software/standards, so no dependabot policy is read`,
    );
  });
}

test("an unreadable standards repository fails the action's policy step closed (exit 2), a synced copy notwithstanding", async () => {
  const env = await standardsStandIn();
  for (const broken of [
    { STANDARDS_REF: "absent" },
    { STANDARDS_REF: "bad..ref" },
  ]) {
    const result = await runPolicySh({ env: { ...env, ...broken } });
    assert.equal(result.status, 2, JSON.stringify(broken));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /::error::download-standards: /u);
  }
});
