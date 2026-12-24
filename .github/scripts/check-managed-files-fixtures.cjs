"use strict";

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const actionDir = path.join(__dirname, "..", "actions", "check-managed-files");

const BOT = "melodic-standards-sync[bot]";
const BOT_EMAIL = "300666570+melodic-standards-sync[bot]@users.noreply.github.com";
const HEAD_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const SOURCE_SHA = "abcdef0123456789abcdef0123456789abcdef01";

const syncMessage = (source) => `chore: sync standards components (${source})`;

function commit(
  sha,
  {
    login = BOT,
    email = BOT_EMAIL,
    committer = "web-flow",
    verified = true,
    reason = "valid",
    message = syncMessage(SOURCE_SHA),
  } = {},
) {
  return {
    sha,
    author: login === null ? null : { login },
    committer: committer === null ? null : { login: committer },
    commit: {
      message,
      author: { email },
      verification: { verified, reason },
    },
  };
}

const TARGET = "melodic-software/target";

const STUB_ENGINE = `#!/usr/bin/env bash
set -euo pipefail
command=$1
shift
while (($#)); do
  case $1 in
    --source-root) source_root=$2 ;;
    --target) target=$2 ;;
    --target-root) target_root=$2 ;;
    *) exit 2 ;;
  esac
  shift 2
done
while IFS=$'\\t' read -r t source dest; do
  [[ $t == "$target" ]] || continue
  if [[ $source == - ]]; then
    case $command in
      retired-paths) printf '%s\\n' "$dest" ;;
      apply) rm -f "$target_root/$dest" ;;
    esac
    continue
  fi
  case $command in
    dest-paths) printf '%s\\n' "$dest" ;;
    apply)
      mkdir -p "$(dirname "$target_root/$dest")"
      cp "$source_root/$source" "$target_root/$dest"
      if [[ $(git -C "$source_root" ls-files -s -- "$source") == 100755* ]]; then
        chmod 755 "$target_root/$dest"
      else
        chmod 644 "$target_root/$dest"
      fi
      ;;
  esac
done <"$source_root/fixture-map.tsv"
`;

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
}

function write(root, file, content, mode = 0o644) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  fs.chmodSync(full, mode);
}

function fixture({ mutateHead = () => {}, mutateBase = () => {}, mutateStandards } = {}) {
  const dir = makeTemporaryDirectory("managed-files-sync-");
  const standards = path.join(dir, "standards");
  const target = path.join(dir, "target");
  fs.mkdirSync(standards);
  fs.mkdirSync(target);

  git(standards, "init", "--quiet", "--initial-branch=main");
  write(standards, "distribution/sync-manifest.mjs", "// engine marker\n");
  write(standards, "distribution/sync-manifest.sh", STUB_ENGINE, 0o755);
  write(
    standards,
    "fixture-map.tsv",
    `${TARGET}\tsrc/config.txt\tmanaged/config.txt\n${TARGET}\tsrc/tool.sh\tmanaged/tool.sh\n`,
  );
  write(standards, "src/config.txt", "config v2\n");
  write(standards, "src/tool.sh", "#!/bin/sh\necho v2\n", 0o755);
  git(standards, "add", "--all");
  git(standards, "commit", "--quiet", "--message", "standards");
  if (mutateStandards) {
    mutateStandards(standards);
    git(standards, "add", "--all");
    git(standards, "commit", "--quiet", "--message", "standards moved");
  }

  git(target, "init", "--quiet", "--initial-branch=main");
  write(target, "README.md", "target\n");
  write(target, "managed/config.txt", "config v1\n");
  write(target, "managed/tool.sh", "#!/bin/sh\necho v1\n", 0o755);
  mutateBase(target);
  git(target, "add", "--all");
  git(target, "commit", "--quiet", "--message", "base");
  const base = git(target, "rev-parse", "HEAD");
  write(target, "managed/config.txt", "config v2\n");
  write(target, "managed/tool.sh", "#!/bin/sh\necho v2\n", 0o755);
  mutateHead(target);
  git(target, "add", "--all");
  git(target, "commit", "--quiet", "--allow-empty", "--message", "sync");

  return {
    dir,
    standards,
    target,
    base,
    head: git(target, "rev-parse", "HEAD"),
    sha: git(standards, "rev-parse", "HEAD"),
  };
}

function spawnScript(fx, script, overrides = {}) {
  return spawnSync("bash", [path.join(actionDir, script)], {
    cwd: fx.target,
    env: {
      ...gitEnv,
      REPOSITORY: TARGET,
      BASE_REF: fx.base,
      HEAD_REF: fx.head,
      STANDARDS_ROOT: fx.standards,
      ...overrides,
    },
    encoding: "utf8",
  });
}

const keepToolAtBase = (target) => write(target, "managed/tool.sh", "#!/bin/sh\necho v1\n", 0o755);

const DEPENDABOT_ID = 49699333;

const WEB_FLOW_ID = 19864447;

function dependabotCommit(
  sha,
  { author = DEPENDABOT_ID, committer = WEB_FLOW_ID, verified = true, reason = "valid" } = {},
) {
  return {
    sha,
    author: author === null ? null : { id: author, login: "dependabot[bot]" },
    committer: { id: committer, login: "web-flow" },
    commit: { verification: { verified, reason } },
  };
}

module.exports = {
  BOT,
  DEPENDABOT_ID,
  HEAD_SHA,
  SOURCE_SHA,
  TARGET,
  actionDir,
  commit,
  dependabotCommit,
  fixture,
  git,
  gitEnv,
  keepToolAtBase,
  spawnScript,
  syncMessage,
  write,
};
