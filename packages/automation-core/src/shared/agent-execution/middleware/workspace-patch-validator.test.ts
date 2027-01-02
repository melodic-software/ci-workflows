import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import {
  commitAll,
  git,
  MADE_UP_TOKEN,
  makeCheckout,
  makeNestedRepository,
  makeRootWithCheckout,
  pathThatIsNotUtf8,
  READ_STAGE,
  runStage,
  WRITE_STAGE,
  write,
} from "./workspace-patch-validator.fixture.ts";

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

test("a commit of the fixture starts no maintenance, which could change the repository during a copy", (t) => {
  const repo = path.join(makeRootWithCheckout(t), "repo");
  for (const [name, value] of [
    ["maintenance.autoDetach", "false"],
    ["maintenance.commit-graph.enabled", "true"],
    ["maintenance.commit-graph.auto", "-1"],
  ] as const) {
    git(repo, "config", name, value);
  }
  write(repo, "edited.txt", "after\n");
  commitAll(repo);
  assert.equal(fs.existsSync(path.join(repo, ".git/objects/info/commit-graphs")), false);
});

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

test("a run whose web requests were not checked exports no patch", async (t) => {
  const change = (repo: string) => write(repo, "edited.txt", "after\n");
  for (const [permissionMode, exported] of [
    ["auto", true],
    ["default", false],
  ] as const) {
    const { patch, status } = await runStage(makeRootWithCheckout(t), WRITE_STAGE, change, {
      startEvent: { type: "system", subtype: "init", permissionMode, tools: ["WebFetch"] },
    });
    assert.equal(patch !== "", exported, permissionMode);
    assert.equal(status, exported ? "pass" : "fail", permissionMode);
  }
});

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
