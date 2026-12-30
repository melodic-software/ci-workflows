import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import gitFixtures from "../../scripts/git-fixtures.cjs";

export const standardsDir =
  process.env.REAL_STANDARDS_ROOT ||
  execFileSync(
    "bash",
    [fileURLToPath(new URL("../download-standards/checkout.sh", import.meta.url))],
    { env: { RUNNER_TEMP: os.tmpdir(), ...process.env, STANDARDS_DIR: "" }, encoding: "utf8" },
  ).trim();

const GIT_ENVIRONMENT = {
  ...process.env,
  ...gitFixtures.NO_GIT_CONFIG,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

export function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENVIRONMENT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export function useTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-ratchets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

export function usePullRequest(t, { base = {}, head = {} }) {
  const dir = useTempDir(t);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFiles(dir, base);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "base"]);
  git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(dir, ["switch", "-q", "-c", "change"]);
  writeFiles(dir, head);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "change"]);
  return dir;
}
