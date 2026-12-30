import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { stagedPromptPath } from "#automation-core/config";

import { readLaneCases } from "./cases.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const REPO_WITHOUT_OWN_SETTINGS = "ci-workflows";
const AUTHOR = ["-c", "user.name=live-eval", "-c", "user.email=live-eval@localhost"];
const CLAUDE_THAT_RECORDS_ITS_START = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { argv, env } = process;
const files = fs
  .readdirSync(env.HOME, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map(({ parentPath, name }) => path.join(parentPath, name))
  .sort()
  .map((file) => [file, fs.readFileSync(file, "utf8")]);
const start = { args: argv.slice(2), env, cwd: process.cwd(), stdin: fs.readFileSync(0, "utf8"), files };
fs.writeFileSync(path.join(__dirname, "start.json"), JSON.stringify(start));
`;

const load = (root, file) => import(pathToFileURL(path.join(root, file)).href);

async function inTempDir(action) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "live-start-")));
  try {
    return await action(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function unpackCommit(commit, dir) {
  const archive = execFileSync("git", ["-C", ROOT, "archive", "--format=tar", commit], {
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  execFileSync("tar", ["-x", "-C", dir], { input: archive });
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
}

function createCheckoutWithoutOverrides(dir) {
  execFileSync("git", ["init", "--quiet", dir]);
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const commit = git(...AUTHOR, "commit-tree", git("write-tree"), "-m", "sample");
  git("update-ref", "refs/remotes/origin/main", commit);
}

async function stagePrompts(root, checkout, { LANES, laneSettings }) {
  const { runPrPayloadAction } = await load(root, ".github/scripts/stage-pr-payloads.mjs");
  const contextDir = path.join(checkout, ".automation-context");
  fs.mkdirSync(contextDir);
  const promptFiles = LANES.map((lane) => {
    const { promptPath } = laneSettings(lane, REPO_WITHOUT_OWN_SETTINGS);
    return [lane, path.relative(root, promptPath)];
  });
  runPrPayloadAction("review-prompts", {
    GITHUB_WORKSPACE: checkout,
    DEFAULT_BRANCH: "main",
    OWNER_THREAT_MODEL_PREFETCHED: "true",
    CONTEXT_DIR: contextDir,
    PROMPT_FILES: JSON.stringify(Object.fromEntries(promptFiles)),
  });
}

function settingsOfCaseRepos(lane, { laneSettings }) {
  const repos = [...new Set(readLaneCases(lane).map(({ repo }) => repo))];
  return repos.map((repo) => {
    const { promptPath, schemaPath, ...settings } = laneSettings(lane, repo);
    return [repo, settings];
  });
}

function withoutPartsThatDifferInEachRun(text, dir, root) {
  return text
    .replaceAll(dir, "")
    .replaceAll(root, "")
    .replace(/automation-harness-\w+/gu, "")
    .replace(/(?<=_at=)[^\s,]+Z/gu, "")
    .replace(/"AUTOMATION_DEADLINE_EPOCH_MS":"\d+"/gu, '"AUTOMATION_DEADLINE_EPOCH_MS":""')
    .replace(/run-\d+-\d+/gu, "run-id");
}

async function recordStart(root, lane, dir) {
  const lanes = await load(root, "evals/pr-review/live/lanes.mjs");
  const { invokeAdapter } = await load(root, "evals/pr-review/live/invoke.mjs");
  const checkout = path.join(dir, "checkout");
  createCheckoutWithoutOverrides(checkout);
  await stagePrompts(root, checkout, lanes);

  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), CLAUDE_THAT_RECORDS_ITS_START, { mode: 0o755 });
  const instructions = path.join(dir, "instructions.md");
  fs.writeFileSync(instructions, "sample");
  const { failureClass } = await invokeAdapter({
    settings: {
      ...lanes.laneSettings(lane, REPO_WITHOUT_OWN_SETTINGS),
      promptPath: path.join(checkout, stagedPromptPath(lane)),
    },
    partition: { workingDir: checkout },
    outputDir: path.join(dir, "out"),
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      TMPDIR: dir,
      AUTOMATION_INVOKE_STANDING_INSTRUCTIONS_PATH: instructions,
      CLAUDE_CODE_OAUTH_TOKEN: "not-a-real-token",
    },
  });
  const file = path.join(bin, "start.json");
  if (!fs.existsSync(file)) {
    throw new Error(`The adapter did not start the reviewer of ${lane}: ${failureClass}`);
  }
  const start = withoutPartsThatDifferInEachRun(fs.readFileSync(file, "utf8"), dir, root);
  return JSON.stringify([start, settingsOfCaseRepos(lane, lanes)]);
}

const readStart = (root, lane) => inTempDir((dir) => recordStart(root, lane, dir));

async function startsDifferently(base, lane) {
  const now = await readStart(ROOT, lane);
  try {
    return now !== (await readStart(base, lane));
  } catch (error) {
    const reason = JSON.stringify(error.message);
    process.stdout.write(`${lane}: its start at the base cannot be read, so it runs: ${reason}\n`);
    return true;
  }
}

export function findLanesThatStartDifferently(commit, lanes) {
  return inTempDir(async (base) => {
    unpackCommit(commit, base);
    const differs = await Promise.all(lanes.map((lane) => startsDifferently(base, lane)));
    return lanes.filter((_, index) => differs[index]);
  });
}
