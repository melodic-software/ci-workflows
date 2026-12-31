import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#automation-core/types";

import gitFixtures from "../../scripts/git-fixtures.cjs";
import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { needsAbility } from "../../scripts/test-abilities.cjs";
import { resolveUvTool } from "./tools/pinned-tool.mjs";
import { SKIPPED_FOLDERS } from "./tools/skipped-folders.mjs";
import { TOOL_PINS } from "./tools/tool-adapters.mjs";

const ANY_VERSION = "1.0.0";

export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

export const writeStandards = (dir, files) =>
  writeFiles(dir, { [SKIPPED_FOLDERS]: '["fixtures"]', ...files });

const answerVersion = (script, answer) => {
  const [shebang, ...body] = script.split("\n");
  const reply = shebang.endsWith("node")
    ? `if (process.argv[2] === "--version") { console.log(${JSON.stringify(answer)}); process.exit(0); }`
    : `[[ "\${1:-}" == --version ]] && { echo '${answer}'; exit 0; }`;
  return [shebang, reply, ...body].join("\n");
};

export function writePinnedTool(bin, tool, script) {
  const { binary, version } = TOOL_PINS[tool] ?? { binary: tool, version: ANY_VERSION };
  fs.writeFileSync(path.join(bin, binary), answerVersion(script, `${binary} ${version}`), {
    mode: 0o755,
  });
}

const toolOptions = new Map();

function runsPinnedTool(pin) {
  try {
    const [command, ...args] = resolveUvTool(pin, process.env);
    return spawnSync(command, [...args, "--version"]).status === 0;
  } catch {
    return false;
  }
}

/** Options for a test that runs the real tool, in the pinned version from PATH or through uvx. */
export function withTool(tool) {
  if (!STATIC_ANALYSIS_TOOL_REGISTRY[tool].needsUv) return {};
  if (!toolOptions.has(tool)) {
    const pin = TOOL_PINS[tool];
    toolOptions.set(tool, needsAbility(`run ${pin.binary} ${pin.version}`, runsPinnedTool(pin)));
  }
  return toolOptions.get(tool);
}

export function initFixtureRepo(files) {
  const dir = makeTemporaryDirectory("sa-fixture-");
  const gitEnv = {
    ...process.env,
    ...gitFixtures.NO_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  git("init", "-q", "-b", "main");
  writeFiles(dir, files);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { dir, gitEnv, git };
}

export function changeFixtureRepo({ base, baseLinks = {}, remove = [], rename = [], edit = {} }) {
  const repository = initFixtureRepo(base);
  const { dir, git } = repository;
  for (const [link, target] of Object.entries(baseLinks)) {
    fs.mkdirSync(path.dirname(path.join(dir, link)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, link));
    git("add", link);
    git("commit", "-q", "-m", `link ${link}`);
  }
  for (const file of remove) fs.rmSync(path.join(dir, file));
  for (const [from, to] of rename) git("mv", from, to);
  writeFiles(dir, edit);
  return repository;
}

export function runProbe(dir, env, bash = "bash") {
  const output = path.join(dir, "probe-output");
  fs.writeFileSync(output, "", "utf8");
  execFileSync(bash, [path.join(import.meta.dirname, "probe-tools.sh")], {
    cwd: dir,
    env: { ...process.env, RUNNER_OS: "Linux", RUNNER_ARCH: "X64", ...env, GITHUB_OUTPUT: output },
  });
  return fs.readFileSync(output, "utf8");
}
