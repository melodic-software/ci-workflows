import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

import type { AllowedEffect } from "#shared/kernel/index.ts";

import { createExecutionPipeline, type RunAgentPipelineInput } from "../index.ts";

const MADE_UP_TOKEN = "made-up-value";
const WRITE_STAGE: readonly AllowedEffect[] = ["read-only", "branch-push"];
const READ_STAGE: readonly AllowedEffect[] = ["read-only"];

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
  });
}

function write(root: string, name: string, content: string | Buffer, mode = 0o644): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function commitAll(repo: string): void {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--message", "commit");
}

function makeNestedRepository(directory: string): void {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, "init", "--quiet");
  write(directory, "nested.txt", "nested\n");
  commitAll(directory);
}

function pathThatIsNotUtf8(repo: string): Buffer {
  return Buffer.concat([Buffer.from(path.join(repo, "submodule-")), Buffer.from([0xff])]);
}

const LINES = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join("");

function makeCheckout(repo: string): void {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet");
  write(repo, ".gitignore", "ignored/\n");
  write(repo, "edited.txt", "before\n");
  write(repo, "deleted.txt", "deleted\n");
  write(repo, "moved.txt", LINES);
  write(repo, "tool.sh", "#!/bin/sh\n");
  write(repo, "image.bin", Buffer.from([0, 1, 2, 3]));
  write(repo, "folder/with space.txt", "before\n");
  fs.symlinkSync("edited.txt", path.join(repo, "link"));
  makeNestedRepository(path.join(repo, "submodule"));
  fs.cpSync(path.join(repo, "submodule"), path.join(repo, "copy"), { recursive: true });
  fs.renameSync(path.join(repo, "copy"), pathThatIsNotUtf8(repo));
  commitAll(repo);
}

function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-patch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeRootWithCheckout(t: TestContext): string {
  const root = makeRoot(t);
  makeCheckout(path.join(root, "repo"));
  return root;
}

async function runStage(
  root: string,
  allowedEffects: readonly AllowedEffect[],
  change: (repo: string) => void,
  gitExecutor?: RunAgentPipelineInput["gitExecutor"],
) {
  const repo = path.join(root, "repo");
  const outputDir = path.join(root, "out");
  fs.mkdirSync(outputDir, { recursive: true });
  const { outcome, runResult } = await createExecutionPipeline({
    processExecutor: async () => {
      change(repo);
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          num_turns: 1,
          result: "done",
        }),
      };
    },
  }).run({
    runId: "gh-run-1",
    stage: "work-implementation",
    harness: "claude-code",
    provider: "anthropic",
    allowedEffects,
    routing: { workType: "coding", capabilityTier: "balanced", enforcement: "catalog-enforced" },
    invocation: {
      promptPath: "",
      workingDir: repo,
      stage: "work-implementation",
      model: "claude-opus-4-6",
      maxTurns: 10,
      allowedTools: ["read"],
      sandbox: { workspaceDir: repo, allowNetworkHosts: [], readOnlyPaths: [], mode: "external" },
      traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
      credential: {
        provider: "env",
        authMode: "oauth-secret",
        envVar: "STAGE_TOKEN",
        secretName: "STAGE_TOKEN",
        value: MADE_UP_TOKEN,
      },
    },
    outputDir,
    promptText: "Implement",
    gitExecutor,
  });
  return {
    problems: runResult.harnessProblems ?? [],
    status: runResult.status,
    patch: outcome.patchPath === undefined ? "" : fs.readFileSync(outcome.patchPath, "utf8"),
  };
}

const PLANTS: Readonly<Record<string, (repo: string, program: string) => void>> = {
  "a file monitor": (repo, program) => {
    git(repo, "config", "core.fsmonitor", program);
  },
  "a filter": (repo, program) => {
    write(repo, ".gitattributes", "*.txt filter=planted\n");
    git(repo, "config", "filter.planted.clean", program);
  },
  "a diff command": (repo, program) => {
    write(repo, ".gitattributes", "*.txt diff=planted\n");
    git(repo, "config", "diff.planted.command", program);
  },
  "a text converter": (repo, program) => {
    write(repo, ".gitattributes", "*.txt diff=planted\n");
    git(repo, "config", "diff.planted.textconv", program);
  },
  "a hook": (repo, program) => {
    fs.mkdirSync(path.join(repo, ".git/hooks"), { recursive: true });
    fs.copyFileSync(program, path.join(repo, ".git/hooks/post-index-change"));
  },
  "a submodule with its own file monitor": (repo, program) => {
    write(repo, ".gitmodules", '[submodule "s"]\n\tpath = submodule\n\turl = x\n\tignore = none\n');
    git(path.join(repo, "submodule"), "config", "core.fsmonitor", program);
  },
  "a submodule whose path is not UTF-8 and that has its own file monitor": (repo, program) => {
    const config = Buffer.concat([pathThatIsNotUtf8(repo), Buffer.from("/.git/config")]);
    fs.appendFileSync(config, `[core]\n\tfsmonitor = ${program}\n`);
  },
  "a new repository with its own file monitor": (repo, program) => {
    makeNestedRepository(path.join(repo, "new"));
    git(path.join(repo, "new"), "config", "core.fsmonitor", program);
  },
  "a nested repository that the index names": (repo, program) => {
    const nested = path.join(repo, "ignored/nested");
    makeNestedRepository(nested);
    git(repo, "add", "--force", "ignored/nested");
    git(nested, "config", "core.fsmonitor", program);
  },
};

for (const [plant, leave] of Object.entries(PLANTS)) {
  for (const [stage, effects] of [
    ["write", WRITE_STAGE],
    ["read-only", READ_STAGE],
  ] as const) {
    test(`${plant} left in the checkout does not run after a ${stage} stage`, async (t) => {
      const root = makeRootWithCheckout(t);
      const marker = path.join(root, "planted-ran");
      const program = path.join(root, "planted.sh");
      write(root, "planted.sh", `#!/bin/sh\necho ran >>'${marker}'\ncat\n`, 0o755);

      const { patch, status, problems } = await runStage(root, effects, (repo) => {
        write(repo, "edited.txt", "after\n");
        write(repo, "created.txt", "created\n");
        leave(repo, program);
        fs.rmSync(marker, { force: true });
      });

      assert.equal(fs.existsSync(marker), false, "the planted program ran");
      if (stage === "write") {
        assert.match(patch, /^-before\n\+after$/mu);
        assert.match(patch, /^\+created$/mu);
      } else {
        assert.equal(status, "fail");
        assert.match(problems.join("\n"), /modified workspace paths: .*edited\.txt/u);
      }
    });
  }
}

test("git gets no credential from the environment", async (t) => {
  const root = makeRootWithCheckout(t);
  const log = path.join(root, "git-env");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  write(root, "bin/git", `#!/bin/sh\nenv >>'${log}'\nexec '${realGit}' "$@"\n`, 0o755);
  const { PATH: hostPath = "" } = process.env;
  t.after(() => {
    process.env.PATH = hostPath;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });
  process.env.PATH = `${path.join(root, "bin")}:${hostPath}`;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = MADE_UP_TOKEN;

  await runStage(root, WRITE_STAGE, (repo) => {
    fs.rmSync(log, { force: true });
    write(repo, "created.txt", "created\n");
  });

  const seen = fs.readFileSync(log, "utf8");
  assert.match(seen, /^PATH=/mu);
  assert.equal(seen.includes(MADE_UP_TOKEN), false);
});

const CHANGES: Readonly<Record<string, (repo: string) => void>> = {
  "an edited file": (repo) => write(repo, "edited.txt", "after\n"),
  "new files": (repo) => {
    write(repo, "created.txt", "created\n");
    write(repo, "new folder/deep/ünïcode.txt", "created\n");
    write(repo, "ignored/output.txt", "ignored\n");
    write(repo, ".automation-context/context.json", "{}\n");
  },
  "a new file next to empty files that Claude Code lists in .git/info/exclude": (repo) => {
    write(repo, "created.txt", "created\n");
    write(repo, ".npmrc", "");
    write(repo, ".git/info/exclude", "# claude-code scrub-mode stubs\n/.npmrc\n");
  },
  "a deleted file": (repo) => fs.rmSync(path.join(repo, "deleted.txt")),
  "a deleted file next to a new one": (repo) => {
    fs.rmSync(path.join(repo, "deleted.txt"));
    write(repo, "created.txt", "created\n");
  },
  "a file moved with git": (repo) => {
    git(repo, "mv", "moved.txt", "folder/moved.txt");
  },
  "a file moved without git": (repo) =>
    fs.renameSync(path.join(repo, "moved.txt"), path.join(repo, "folder/moved.txt")),
  "binary files": (repo) => {
    write(repo, "image.bin", Buffer.from([0, 9, 9, 9]));
    write(repo, "created.bin", Buffer.from([0, 255, 254]));
  },
  "mode changes": (repo) => {
    fs.chmodSync(path.join(repo, "tool.sh"), 0o755);
    write(repo, "created.sh", "#!/bin/sh\n", 0o755);
  },
  "a changed link": (repo) => {
    fs.rmSync(path.join(repo, "link"));
    fs.symlinkSync("tool.sh", path.join(repo, "link"));
  },
  "a staged change": (repo) => {
    write(repo, "edited.txt", "after\n");
    write(repo, "created.txt", "created\n");
    git(repo, "add", "edited.txt", "created.txt");
  },
  "a submodule at another commit": (repo) => {
    write(repo, "submodule/nested.txt", "changed\n");
    commitAll(path.join(repo, "submodule"));
    write(repo, "created.txt", "created\n");
  },
  "a new nested repository": (repo) => makeNestedRepository(path.join(repo, "new repository")),
  nothing: () => {},
};

function patchFromPlainGit(root: string, change: (repo: string) => void): string {
  const repo = path.join(root, "plain");
  makeCheckout(repo);
  change(repo);
  if (git(repo, "status", "--porcelain").includes("?? ")) {
    git(repo, "add", "--intent-to-add", "--", ".", ":(exclude).automation-context");
  }
  return git(repo, "diff", "HEAD");
}

for (const [name, change] of Object.entries(CHANGES)) {
  test(`the patch is what plain git gives for ${name}`, async (t) => {
    const root = makeRootWithCheckout(t);
    const { patch, status } = await runStage(root, WRITE_STAGE, change);
    assert.equal(status, "pass");
    assert.equal(patch, patchFromPlainGit(root, change));
    assert.equal(patch === "", name === "nothing");
  });
}

test("work that the agent committed is in the patch and counts as a change", async (t) => {
  const change = (repo: string) => {
    write(repo, "edited.txt", "after\n");
    commitAll(repo);
  };
  const writeRoot = makeRootWithCheckout(t);
  assert.match((await runStage(writeRoot, WRITE_STAGE, change)).patch, /^\+after$/mu);

  const readRoot = makeRootWithCheckout(t);
  assert.deepEqual((await runStage(readRoot, READ_STAGE, change)).problems, [
    "Read-only stage modified workspace paths: edited.txt",
  ]);
});

test("a read-only stage reports a file that was changed before it and again during it", async (t) => {
  const root = makeRootWithCheckout(t);
  const repo = path.join(root, "repo");
  write(repo, "edited.txt", "prepared\n");
  write(repo, "tool.sh", "#!/bin/bash\n");
  fs.rmSync(path.join(repo, "deleted.txt"));

  const untouched = await runStage(root, READ_STAGE, () => {});
  assert.deepEqual(untouched.problems, []);
  assert.equal(untouched.status, "pass");

  const rewritten = await runStage(root, READ_STAGE, () => {
    write(repo, "edited.txt", "after\n");
    write(repo, "moved.txt", "after\n");
  });
  assert.deepEqual(rewritten.problems, [
    "Read-only stage modified workspace paths: moved.txt, edited.txt",
  ]);
  assert.equal(rewritten.status, "fail");
});

test("a read-only stage reports rewritten, deleted, and newly added files in untracked paths", async (t) => {
  const root = makeRootWithCheckout(t);
  const repo = path.join(root, "repo");
  write(repo, "scratch.txt", "before\n");
  write(repo, "scratch-dir/existing.txt", "before\n");

  const untouched = await runStage(root, READ_STAGE, () => {});
  assert.deepEqual(untouched.problems, []);
  assert.equal(untouched.status, "pass");

  const rewritten = await runStage(root, READ_STAGE, () => {
    write(repo, "scratch.txt", "after\n");
  });
  assert.deepEqual(rewritten.problems, ["Read-only stage modified workspace paths: scratch.txt"]);
  assert.equal(rewritten.status, "fail");

  const deletedAndAdded = await runStage(root, READ_STAGE, () => {
    fs.rmSync(path.join(repo, "scratch.txt"));
    write(repo, "scratch-dir/added.txt", "new\n");
  });
  assert.deepEqual(deletedAndAdded.problems, [
    "Read-only stage modified workspace paths: scratch.txt",
    "Read-only stage left untracked files: scratch-dir/added.txt",
  ]);
  assert.equal(deletedAndAdded.status, "fail");
});

const UNSEEN_EDITS: Readonly<Record<string, (repo: string) => void>> = {
  "cannot be read": (repo) => write(repo, ".git/index", "not an index"),
  "marks the file as unchanged": (repo) => {
    git(repo, "update-index", "--assume-unchanged", "edited.txt");
  },
};

for (const [name, hide] of Object.entries(UNSEEN_EDITS)) {
  test(`a read-only stage reports an edit when the checkout's index ${name}`, async (t) => {
    const root = makeRootWithCheckout(t);
    const { problems } = await runStage(root, READ_STAGE, (repo) => {
      write(repo, "edited.txt", "after\n");
      hide(repo);
    });
    assert.deepEqual(problems, ["Read-only stage modified workspace paths: edited.txt"]);
  });
}

const NOT_COMPARED = "Read-only stage: git could not compare the workspace with its start";

test("a read-only stage that git could not read from the start on says so", async (t) => {
  const gitExecutor = async () => ({ exitCode: 1, stdout: "" });
  const { problems, status } = await runStage(makeRoot(t), READ_STAGE, () => {}, gitExecutor);
  assert.deepEqual(problems, [NOT_COMPARED]);
  assert.equal(status, "pass");
});

for (const failingCommand of ["diff", "ls-files"] as const) {
  test(`a read-only stage fails when ${failingCommand} fails during start snapshot`, async (t) => {
    const gitExecutor = async (args: readonly string[]) =>
      args[0] === failingCommand ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: "" };
    const { problems, status } = await runStage(makeRoot(t), READ_STAGE, () => {}, gitExecutor);
    assert.deepEqual(problems, [NOT_COMPARED]);
    assert.equal(status, "fail");
  });
}

test("a read-only stage handles a freshly initialized repository with an unborn HEAD", async (t) => {
  const root = makeRoot(t);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet");
  write(repo, "staged.txt", "before\n");
  git(repo, "add", "staged.txt");
  write(repo, "scratch.txt", "before\n");

  const untouched = await runStage(root, READ_STAGE, () => {});
  assert.deepEqual(untouched.problems, []);
  assert.equal(untouched.status, "pass");

  const rewritten = await runStage(root, READ_STAGE, () => {
    write(repo, "staged.txt", "after\n");
    write(repo, "scratch.txt", "after\n");
  });
  assert.deepEqual(rewritten.problems, [
    "Read-only stage modified workspace paths: staged.txt, scratch.txt",
  ]);
  assert.equal(rewritten.status, "fail");
});

const LOST_STARTS: Readonly<Record<string, (repo: string) => void>> = {
  "the git data is gone": (repo) => fs.rmSync(path.join(repo, ".git"), { recursive: true }),
  "the git data was moved": (repo) => {
    fs.renameSync(path.join(repo, ".git"), path.join(repo, "../moved"));
    write(repo, ".git", "gitdir: ../moved\n");
  },
  "the files of the start commit cannot be read": (repo) => {
    const tree = git(repo, "rev-parse", "HEAD^{tree}").trim();
    fs.rmSync(path.join(repo, ".git/objects", tree.slice(0, 2), tree.slice(2)));
  },
};

for (const [name, lose] of Object.entries(LOST_STARTS)) {
  test(`a read-only stage fails when ${name}`, async (t) => {
    const root = makeRootWithCheckout(t);
    const { problems, status } = await runStage(root, READ_STAGE, (repo) => {
      write(repo, "edited.txt", "after\n");
      lose(repo);
    });
    assert.equal(status, "fail");
    assert.ok(problems.includes(NOT_COMPARED), problems.join("\n"));
  });
}

test("a file that .git/info/exclude lists counts as a change once it has content", async (t) => {
  const change = (repo: string) => {
    write(repo, ".npmrc", "");
    write(repo, "a [b]* c ", "");
    write(repo, "a b c ", "created\n");
    write(repo, "package.json", "{}\n");
    write(repo, ".git/info/exclude", "/.npmrc\n/a*\n/package.json\n");
  };
  const writeRoot = makeRootWithCheckout(t);
  const { patch } = await runStage(writeRoot, WRITE_STAGE, change);
  assert.deepEqual(
    [...patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gmu)].map(([, name]) => name),
    ["a b c ", "package.json"],
  );

  const readRoot = makeRootWithCheckout(t);
  const { problems } = await runStage(readRoot, READ_STAGE, change);
  assert.deepEqual(problems, ['Read-only stage left untracked files: "a b c ", package.json']);
});

test("a folder with a submodule that became a link does not hide new files", async (t) => {
  const root = makeRootWithCheckout(t);
  const repo = path.join(root, "repo");
  makeNestedRepository(path.join(repo, "linked/submodule"));
  commitAll(repo);
  const { patch } = await runStage(root, WRITE_STAGE, () => {
    write(repo, "created.txt", "created\n");
    fs.renameSync(path.join(repo, "linked"), path.join(root, "outside"));
    fs.symlinkSync("../outside", path.join(repo, "linked"));
  });
  assert.match(patch, /^\+created$/mu);
  assert.match(patch, /^diff --git a\/linked b\/linked\nnew file mode 120000$/mu);
  assert.match(patch, /^diff --git a\/linked\/submodule .+\ndeleted file mode 160000$/mu);
});

test("a named pipe in place of .git/info/exclude does not hold up the check", async (t) => {
  const root = makeRootWithCheckout(t);
  const started = Date.now();
  const { patch } = await runStage(root, WRITE_STAGE, (repo) => {
    write(repo, "edited.txt", "after\n");
    fs.rmSync(path.join(repo, ".git/info/exclude"), { force: true });
    fs.mkdirSync(path.join(repo, ".git/info"), { recursive: true });
    execFileSync("mkfifo", [path.join(repo, ".git/info/exclude")]);
  });
  assert.match(patch, /^\+after$/mu);
  assert.ok(Date.now() - started < 15_000);
});

test("a checkout with a split index gives a patch", async (t) => {
  const root = makeRootWithCheckout(t);
  const repo = path.join(root, "repo");
  git(repo, "update-index", "--split-index");
  const { patch } = await runStage(root, WRITE_STAGE, () => write(repo, "edited.txt", "after\n"));
  assert.match(patch, /^\+after$/mu);
});

test("a linked worktree gives a patch and keeps its index", async (t) => {
  const root = makeRoot(t);
  const main = path.join(root, "main");
  makeCheckout(main);
  git(main, "worktree", "add", "--quiet", "--detach", path.join(root, "repo"));
  const { patch } = await runStage(root, WRITE_STAGE, (repo) =>
    write(repo, "created.txt", "created\n"),
  );
  assert.match(patch, /^\+created$/mu);
  assert.equal(git(path.join(root, "repo"), "status", "--porcelain"), "?? created.txt\n");
});

test("a write stage withholds changes.patch when the diff contains a collected credential", async (t) => {
  const root = makeRootWithCheckout(t);
  const { patch, status, problems } = await runStage(root, WRITE_STAGE, (repo) =>
    write(repo, "leaked.txt", `secret=${MADE_UP_TOKEN}\n`),
  );
  assert.equal(patch, "");
  assert.equal(status, "fail");
  assert.ok(problems.some((entry) => typeof entry === "string" && /patch withheld/u.test(entry)));
});
