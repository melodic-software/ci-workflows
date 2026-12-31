import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  commitAll,
  git,
  MADE_UP_TOKEN,
  makeCheckout,
  makeNestedRepository,
  makeRoot,
  makeRootWithCheckout,
  READ_STAGE,
  runStage,
  WRITE_STAGE,
  write,
} from "./workspace-patch-validator.fixture.ts";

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
  const { problems, status } = await runStage(makeRoot(t), READ_STAGE, () => {}, { gitExecutor });
  assert.deepEqual(problems, [NOT_COMPARED]);
  assert.equal(status, "pass");
});

for (const failingCommand of ["diff", "ls-files"] as const) {
  test(`a read-only stage fails when ${failingCommand} fails during start snapshot`, async (t) => {
    const gitExecutor = async (args: readonly string[]) =>
      args[0] === failingCommand ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: "" };
    const { problems, status } = await runStage(makeRoot(t), READ_STAGE, () => {}, { gitExecutor });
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

const withSandboxedShell = (root: string) => ({
  tempRootDir: root,
  invocation: {
    tools: ["Bash"],
    allowedTools: ["Bash"],
    sandbox: {
      workspaceDir: path.join(root, "repo"),
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "bwrap" as const,
    },
  },
});
const listHarnessHomes = (root: string) =>
  fs.readdirSync(root).filter((name) => name.startsWith("automation-harness-"));

for (const [name, effects] of [
  ["write", WRITE_STAGE],
  ["read-only", READ_STAGE],
] as const) {
  test(`a ${name} stage neither exports nor reports the files that the sandbox needs`, async (t) => {
    const root = makeRootWithCheckout(t);
    let seen = "";
    const { patch, problems, status } = await runStage(
      root,
      effects,
      (repo) => {
        seen = fs.readFileSync(path.join(repo, ".mcp.json"), "utf8");
      },
      withSandboxedShell(root),
    );
    assert.equal(seen, "{}\n");
    assert.equal(patch, "");
    assert.deepEqual(problems, []);
    assert.equal(status, "pass");
  });
}

test("a folder that the agent made unreadable fails the run, and the isolated home is deleted", async (t) => {
  const root = makeRootWithCheckout(t);
  const config = path.join(root, "repo", ".claude");
  let homes: readonly string[] = [];
  const run = runStage(
    root,
    WRITE_STAGE,
    () => {
      homes = listHarnessHomes(root);
      fs.chmodSync(config, 0o000);
    },
    withSandboxedShell(root),
  );
  try {
    await assert.rejects(run, { code: "EACCES" });
  } finally {
    fs.chmodSync(config, 0o755);
  }
  assert.equal(homes.length, 1);
  assert.deepEqual(listHarnessHomes(root), []);
  assert.equal(fs.existsSync(path.join(root, "out", "changes.patch")), false);
});
