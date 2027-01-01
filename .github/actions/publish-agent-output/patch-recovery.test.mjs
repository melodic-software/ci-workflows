import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import expressions from "#scripts/actions-expression.cjs";
import { downloadStandards, exportPatch, skipScan } from "#scripts/agent-stage-export-fixture.mjs";
import gitFixtures from "#scripts/git-fixtures.cjs";
import temporaryDirectories from "#scripts/temporary-directories.cjs";
import workflowYaml from "#scripts/workflow-yaml";

import { PATCH_RETENTION_DAYS } from "./patch-recovery.mjs";

const { commitFiles, git, writeFiles } = gitFixtures;
const REPOSITORY = "acme/demo";
const RUN_ID = "7777";
const PLANTED_TOKEN = ["gh", "p_", "a1B2c3".repeat(6)].join("");
const ACTION_FILE = path.join(import.meta.dirname, "action.yml");
const { steps } = workflowYaml.parseWorkflow(fs.readFileSync(ACTION_FILE, "utf8")).runs;
const LEFTOVERS = path.join(import.meta.dirname, "../report-agent-leftovers/run.mjs");
const upload = steps.find(({ name }) => name === "Upload workspace patch artifact");

function makeChange(files) {
  const root = temporaryDirectories.makeTemporaryDirectory("patch-recovery-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  const baseSha = commitFiles(repo, { "notes.txt": "one\ntwo\nthree\nfour\nfive\nsix\n" });
  git(root, "clone", "--quiet", repo, "clone");
  writeFiles(repo, files);
  return { root, repo, baseSha, clone: path.join(root, "clone") };
}

function publish({ root }, { outputs }, { isPushed = false } = {}) {
  const inputs = {
    "patch-artifact-name": outputs["artifact-name"] ?? "",
    "patch-artifact-path": outputs["artifact-path"] ?? "",
  };
  const resolve = (value) => expressions.evaluate(value, { inputs });
  const summary = path.join(root, "summary.md");
  fs.writeFileSync(summary, "");
  const run = spawnSync(process.execPath, [LEFTOVERS], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATCH_ARTIFACT: inputs["patch-artifact-name"],
      PUSHED: String(isPushed),
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_RUN_ID: RUN_ID,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  return { isStored: Boolean(resolve(upload.if)), summary: fs.readFileSync(summary, "utf8") };
}

function readCommands(summary) {
  return [...summary.matchAll(/```bash\n\s*(.+)\n\s*```/gu)].map(([, command]) => command);
}

function zipPatch(root, { outputs }) {
  const folder = path.join(root, "artifact");
  fs.mkdirSync(folder);
  git(folder, "init", "--quiet");
  commitFiles(folder, { [outputs["artifact-name"]]: fs.readFileSync(outputs["artifact-path"]) });
  const file = path.join(root, "artifact.zip");
  git(folder, "archive", "--format=zip", `--output=${file}`, "HEAD");
  return fs.readFileSync(file);
}

async function serveArtifact(t, name, content) {
  const api = `/repos/${REPOSITORY}/actions`;
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://api.github.localhost");
    if (pathname === `${api}/artifacts/1/zip`) {
      response.end(content);
      return;
    }
    response.statusCode = pathname === `${api}/runs/${RUN_ID}/artifacts` ? 200 : 404;
    response.setHeader("content-type", "application/json");
    const url = `http://api.github.localhost${api}/artifacts/1/zip`;
    response.end(JSON.stringify({ artifacts: [{ name, archive_download_url: url }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function runInClone({ root, clone }, command, proxy) {
  const child = spawn("bash", ["-c", command], {
    cwd: clone,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GH_CONFIG_DIR: path.join(root, "gh"),
      GH_HOST: "github.localhost",
      GH_ENTERPRISE_TOKEN: "stand-in",
      GH_TOKEN: "stand-in",
      http_proxy: proxy,
      ...gitFixtures.NO_GIT_CONFIG,
    },
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      log += chunk;
    });
  }
  const [status] = await once(child, "close");
  return { status, log };
}

function exportUnscanned(change) {
  const savedPath = process.env.PATH;
  Object.assign(process.env, skipScan());
  try {
    return exportPatch(change, { stage: "ad-hoc-draft" });
  } finally {
    process.env.PATH = savedPath;
  }
}

test("the two commands of the summary bring a stored patch into a clone that has moved on", async (t) => {
  const image = Buffer.from([0, 1, 2, 255]);
  const change = makeChange({
    "notes.txt": "one\ntwo\nthree\nfour\nfive\nSIX\n",
    "new/file.txt": "new\n",
    "image.bin": image,
  });
  const exported = exportUnscanned(change);
  const { isStored, summary } = publish(change, exported);
  assert.equal(isStored, true);
  const commands = readCommands(summary);
  assert.equal(commands.length, 2);
  commitFiles(change.clone, { "notes.txt": "zero\none\ntwo\nthree\nfour\nfive\nsix\n" });

  const proxy = await serveArtifact(
    t,
    exported.outputs["artifact-name"],
    zipPatch(change.root, exported),
  );
  for (const command of commands) {
    const { status, log } = await runInClone(change, command, proxy);
    assert.equal(status, 0, log);
  }
  const read = (name) => fs.readFileSync(path.join(change.clone, name));
  assert.equal(read("notes.txt").toString(), "zero\none\ntwo\nthree\nfour\nfive\nSIX\n");
  assert.equal(read("new/file.txt").toString(), "new\n");
  assert.deepEqual(read("image.bin"), image);
});

test("the log of the agent job names the same commands, for a run that is cancelled later", () => {
  const change = makeChange({ "notes.txt": "changed\n" });
  const exported = exportUnscanned(change);
  const step = steps.find(({ name }) => name === "Log how to recover the patch");
  assert.equal(step.if, upload.if);
  const { status, stdout } = spawnSync("bash", ["-c", step.run], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTION_PATH: import.meta.dirname,
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_RUN_ID: RUN_ID,
      PATCH_ARTIFACT: exported.outputs["artifact-name"],
    },
  });
  assert.equal(status, 0);
  const commands = readCommands(publish(change, exported).summary);
  assert.deepEqual(stdout.trimEnd().split("\n").slice(1), commands);
});

test("the patch is stored as a zip file, because gh run download refuses a plain file", async (t) => {
  const change = makeChange({ "notes.txt": "changed\n" });
  const exported = exportUnscanned(change);
  const [download] = readCommands(publish(change, exported).summary);
  const plain = fs.readFileSync(exported.outputs["artifact-path"]);
  const proxy = await serveArtifact(t, exported.outputs["artifact-name"], plain);
  const { status, log } = await runInClone(change, download, proxy);
  assert.equal(status, 1);
  assert.match(log, /not a valid zip file/u);
  assert.equal(upload.with.archive, undefined);
});

test("the summary names how long GitHub keeps the patch", () => {
  assert.equal(upload.with["retention-days"], PATCH_RETENTION_DAYS);
  const change = makeChange({ "notes.txt": "changed\n" });
  const { summary } = publish(change, exportUnscanned(change));
  assert.ok(summary.includes(`after ${upload.with["retention-days"]} days`));
});

test("a change that was pushed needs no recovery", () => {
  const change = makeChange({ "notes.txt": "changed\n" });
  const { isStored, summary } = publish(change, exportUnscanned(change), { isPushed: true });
  assert.deepEqual({ isStored, summary }, { isStored: true, summary: "" });
});

test("a patch that the scan for secrets refused is neither stored nor offered", () => {
  const change = makeChange({ "notes.txt": `value=${PLANTED_TOKEN}\n` });
  const exported = exportPatch(change, {
    stage: "ad-hoc-draft",
    standardsDir: downloadStandards(),
  });
  assert.equal(exported.outputs["patch-kind"], "rejected", exported.log);
  assert.deepEqual(exported.storedPatches, []);
  assert.deepEqual(publish(change, exported), { isStored: false, summary: "" });
});

test("a run without a change offers no patch", () => {
  const change = makeChange({});
  const exported = exportUnscanned(change);
  assert.equal(exported.outputs["patch-kind"], "none", exported.log);
  assert.deepEqual(publish(change, exported), { isStored: false, summary: "" });
});
