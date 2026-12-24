"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { TARGET, actionDir, git, gitEnv } = require("./check-managed-files-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const verifySync = path.join(actionDir, "verify-sync.sh");

const LOCK = ".github/workflows/actions.lock";
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);

function commit(cwd, message) {
  git(cwd, "add", "--all");
  git(cwd, "commit", "--quiet", "--allow-empty", "--message", message);
  return git(cwd, "rev-parse", "HEAD");
}

const ciWorkflows = makeTemporaryDirectory("managed-files-ci-workflows-");
git(ciWorkflows, "init", "--quiet", "--initial-branch=main");
const CI_OLD = commit(ciWorkflows, "old main");
const CI_NEW = commit(ciWorkflows, "new main");
git(ciWorkflows, "switch", "--quiet", "--detach");
const CI_UNMERGED = commit(ciWorkflows, "never merged");
git(ciWorkflows, "branch", "pull-request");

const actions = makeTemporaryDirectory("managed-files-actions-");
function actionRepo(name, tag) {
  const root = path.join(actions, `${name}.git`);
  fs.mkdirSync(root);
  git(root, "init", "--quiet", "--initial-branch=main");
  const sha = commit(root, tag);
  git(root, "tag", tag);
  return { root, sha };
}
const { root: checkoutRepo, sha: CHECKOUT_TAG } = actionRepo("checkout", "v7");
const CHECKOUT_UNTAGGED = commit(checkoutRepo, "not released");
const { sha: CACHE_TAG } = actionRepo("cache", "v6");
const { sha: FOO_TAG } = actionRepo("foo", "v1");

function lock({
  ci = CI_OLD,
  checkout = OLD,
  third = OLD,
  setup = "a".repeat(40),
  repoId = "7",
} = {}) {
  return `version: 'v0.0.3'
workflows:
    '.github/workflows/bump.yml':
        - 'actions/checkout@v7'
        - 'melodic-software/ci-workflows@main'
dependencies:
    'actions/checkout@v7':
        ref: 'v7'
        commit: 'sha1-${checkout}'
        repo_id: ${repoId}
    'actions/setup-python@${setup}':
        ref: 'v7.1.0'
        commit: 'sha1-${setup}'
        repo_id: 8
    'melodic-software/ci-workflows@main':
        ref: 'main'
        commit: 'sha1-${ci}'
        repo_id: 9
        uses:
            - 'actions/setup-python@${setup}'
    'some/action@v1':
        ref: 'v1'
        commit: 'sha1-${third}'
        repo_id: 10
`;
}

const REPOSITORIES = {
  "actions/checkout": { id: 7 },
  "actions/cache": { id: 11 },
};

const DAY = 86_400_000;
const released = (days) => ({
  immutable: true,
  published_at: new Date(Date.now() - days * DAY).toISOString(),
});
const RELEASES = {
  "actions/checkout/releases/tags/v7": released(30),
  "actions/cache/releases/tags/v6": released(30),
};

const compositeAction = (uses) => ({
  content: Buffer.from(
    `runs:\n  steps:\n${uses.map((key) => `    - uses: ${key}\n`).join("")}`,
  ).toString("base64"),
});

function githubApi({
  repositories = REPOSITORIES,
  releases = RELEASES,
  compares = {},
  ciUses,
  ciPathUses = {},
} = {}) {
  const replies = {};
  const ciFile = ciUses && compositeAction(ciUses);
  for (const [name, found] of Object.entries(repositories)) {
    replies[name] =
      found === "moved"
        ? '{"message":"Moved"}\n301'
        : `${JSON.stringify({ owner: { id: 1 }, default_branch: "main", ...found })}\n200`;
  }
  for (const [path, release] of Object.entries(releases)) {
    const tag = path.split("/").at(-1);
    replies[path] = `${JSON.stringify({ tag_name: tag, ...release })}\n200`;
  }
  for (const [dir, uses] of Object.entries(ciPathUses)) {
    replies[`melodic-software/ci-workflows/contents/${dir}/action.yml?ref=${CI_NEW}`] =
      `${JSON.stringify(compositeAction(uses))}\n200`;
  }
  for (const [path, status] of Object.entries(compares)) {
    replies[`${path}?per_page=1`] = `${JSON.stringify({ status })}\n200`;
  }
  return `#!${process.execPath}
const path = process.argv.at(-1).slice("https://api.github.com/repos/".length);
const replies = ${JSON.stringify(replies)};
const ciFile = ${JSON.stringify(ciFile ?? null)};
process.stdout.write(
  replies[path] ??
    (ciFile && path.startsWith("melodic-software/ci-workflows/contents/")
      ? JSON.stringify(ciFile) + "\\n200"
      : null) ??
    (path.includes("/contents/action.yml")
      ? \`\${JSON.stringify({ content: Buffer.from("runs:\\n  using: node24\\n").toString("base64") })}\\n200\`
      : path.includes("/compare/") ? '{"status":"ahead"}\\n200' : '{"message":"Not Found"}\\n404'),
);
`;
}

const ENGINE = `#!/usr/bin/env bash
case $1 in
  dest-paths) echo managed.txt ;;
  apply) while (($#)); do [[ $1 == --target-root ]] && echo v2 >"$2/managed.txt"; shift; done ;;
esac
`;

function verify({
  before = lock(),
  after,
  mainMovesLock = false,
  stubs = {},
  engine = ENGINE,
  extraEnv = {},
  targetFiles = {},
  headFiles = {},
  upstream = ciWorkflows,
  laterCooldownDays,
}) {
  const dir = makeTemporaryDirectory("managed-files-lock-");
  const [standards, target] = ["standards", "target"].map((name) => path.join(dir, name));
  const write = (root, file, text) => {
    const full = path.join(root, file);
    if (text === null) return fs.rmSync(full, { force: true });
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return fs.writeFileSync(full, text);
  };
  for (const root of [standards, target]) {
    fs.mkdirSync(root);
    git(root, "init", "--quiet", "--initial-branch=main");
  }
  write(standards, "distribution/sync-manifest.mjs", "// engine marker\n");
  write(standards, "distribution/sync-manifest.sh", engine);
  const writePolicy = (days) =>
    write(
      standards,
      "components/dependabot-policy/policy.json",
      JSON.stringify({
        cooldownDays: { patch: days, minor: days },
        fastTrack: { "github-actions": [] },
        autoMerge: { publishers: { "actions/*": { tier: "auto" } } },
      }),
    );
  writePolicy(3);
  const syncSource = commit(standards, "standards");
  if (laterCooldownDays) {
    writePolicy(laterCooldownDays);
    commit(standards, "a longer wait");
    git(standards, "checkout", "--quiet", "--detach", syncSource);
  }

  write(target, "managed.txt", "v1\n");
  for (const [file, text] of Object.entries(targetFiles)) write(target, file, text);
  write(target, LOCK, before);
  let base = commit(target, "base");
  git(target, "switch", "--quiet", "--create", "chore/standards-sync");
  write(target, "managed.txt", "v2\n");
  for (const [file, text] of Object.entries(headFiles)) write(target, file, text);
  write(target, LOCK, after);
  const head = commit(target, "sync");
  if (mainMovesLock) {
    git(target, "switch", "--quiet", "main");
    write(target, LOCK, lock({ third: NEW }));
    base = commit(target, "a lock change landed on main");
  }
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  for (const [name, script] of Object.entries({
    curl: githubApi(),
    ...stubs,
  })) {
    fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  }
  return spawnSync("bash", [verifySync], {
    cwd: target,
    encoding: "utf8",
    env: {
      ...gitEnv,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.${upstream}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/melodic-software/ci-workflows.git",
      GIT_CONFIG_KEY_1: `url.${actions}/.insteadOf`,
      GIT_CONFIG_VALUE_1: "https://github.com/actions/",
      REPOSITORY: TARGET,
      BASE_REF: base,
      HEAD_REF: head,
      STANDARDS_ROOT: standards,
      ...extraEnv,
    },
  });
}

function assertRejected(result, problem) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const errorLines = result.stderr.split("\n").filter((line) => line.startsWith("::error::"));
  assert.equal(errorLines.length, 1, result.stderr);
  const decoded = errorLines[0].slice("::error::".length).split("%0A");
  assert.ok(decoded.includes(`  - ${LOCK}: ${problem}`), result.stderr);
}

const SETUP_B = `actions/setup-python@${"b".repeat(40)}`;

test("a sync PR that advances only the ci-workflows lock passes, with the uses its action files declare", () => {
  for (const [after, ciUses] of [
    [lock({ ci: CI_NEW }), undefined],
    [lock({ ci: CI_NEW, setup: "b".repeat(40) }), [SETUP_B]],
  ]) {
    const result = verify({ after, stubs: { curl: githubApi({ ciUses }) } });
    assert.equal(result.status, 0, result.stderr);
  }
  assertRejected(
    verify({ after: lock({ ci: CI_NEW, setup: "b".repeat(40) }) }),
    "melodic-software/ci-workflows@main: its uses are not what its action file declares at that commit",
  );
});

test("a sync PR's ci-workflows uses are read from the actions the head's locked workflows use", () => {
  const targetFiles = {
    ".github/workflows/bump.yml":
      "jobs:\n  a:\n    steps:\n      - uses: melodic-software/ci-workflows/.github/actions/x@main\n",
  };
  const after = lock({ ci: CI_NEW, setup: "b".repeat(40) });
  const result = verify({
    after,
    targetFiles,
    stubs: {
      curl: githubApi({ ciPathUses: { ".github/actions/x": [SETUP_B] } }),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assertRejected(
    verify({
      after,
      targetFiles,
      stubs: {
        curl: githubApi({ ciPathUses: { ".github/actions/y": [SETUP_B] } }),
      },
    }),
    "the locks could not be compared: melodic-software/ci-workflows has no action file at .github/actions/x",
  );
});

test("the lock is compared with the merge base, not a main that moved on", () => {
  const result = verify({ after: lock({ ci: CI_NEW }), mainMovesLock: true });
  assert.equal(result.status, 0, result.stderr);
});

test("a sync PR that moves a third-party tag in the lock fails, named", () => {
  assertRejected(
    verify({ after: lock({ ci: CI_NEW, third: NEW }) }),
    `some/action@v1: sha1-${OLD} -> sha1-${NEW}`,
  );
});

test("a sync PR that moves an official action to its tag's commit passes, with or without ci-workflows", () => {
  for (const ci of [CI_OLD, CI_NEW]) {
    const result = verify({ after: lock({ ci, checkout: CHECKOUT_TAG }) });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("a sync PR whose ci-workflows brings or drops an official tag passes", () => {
  const entry = (commit) => `    'actions/cache@v6':
        ref: 'v6'
        commit: 'sha1-${commit}'
        repo_id: 11
`;
  const locked = (ci, commit, used = commit !== undefined) =>
    lock({ ci })
      .replace("dependencies:\n", `$&${commit ? entry(commit) : ""}`)
      .replace("        uses:\n", `$&${used ? "            - 'actions/cache@v6'\n" : ""}`);
  const setup = `actions/setup-python@${"a".repeat(40)}`;
  for (const [before, after, ciUses] of [
    [undefined, CACHE_TAG, ["actions/cache@v6", setup]],
    [OLD, undefined, [setup]],
  ]) {
    const result = verify({
      before: locked(CI_OLD, before),
      after: locked(CI_NEW, after),
      stubs: { curl: githubApi({ ciUses }) },
    });
    assert.equal(result.status, 0, result.stderr);
  }
  assertRejected(
    verify({ before: locked(CI_OLD), after: locked(CI_NEW, NEW) }),
    `actions/cache@v6: absent -> sha1-${NEW} is not the commit its tag points to`,
  );
  for (const ci of [CI_OLD, CI_NEW]) {
    assertRejected(
      verify({ before: locked(CI_OLD), after: locked(ci, CACHE_TAG, false) }),
      "actions/cache@v6: added while no changed entry started using it",
    );
    assertRejected(
      verify({ before: locked(CI_OLD, OLD, false), after: locked(ci) }),
      "actions/cache@v6: removed while no changed entry stopped using it",
    );
  }
});

test("a sync PR that moves an official action to a tag released within the wait, or to an older commit, fails, named", () => {
  const after = lock({ checkout: CHECKOUT_TAG });
  assertRejected(
    verify({
      after,
      stubs: {
        curl: githubApi({
          releases: {
            ...RELEASES,
            "actions/checkout/releases/tags/v7": released(0.001),
          },
        }),
      },
    }),
    "actions/checkout@v7: its release is younger than the policy's wait",
  );
  assertRejected(
    verify({
      after,
      stubs: {
        curl: githubApi({
          compares: {
            [`actions/checkout/compare/${OLD}...${CHECKOUT_TAG}`]: "behind",
          },
        }),
      },
    }),
    `actions/checkout@v7: sha1-${OLD} -> sha1-${CHECKOUT_TAG} is not a later commit than the locked one`,
  );
});

test("a sync PR made from an older standards commit still meets the release wait of standards main", () => {
  const after = lock({ checkout: CHECKOUT_TAG });
  const allowed = verify({ after, laterCooldownDays: 5 });
  assert.equal(allowed.status, 0, allowed.stderr);
  assertRejected(
    verify({ after, laterCooldownDays: 60 }),
    "actions/checkout@v7: its release is younger than the policy's wait",
  );
});

test("a sync PR that adds an official action through uses its action file does not declare fails, named", () => {
  const after = lock({ checkout: CHECKOUT_TAG })
    .replace(
      "        repo_id: 7\n",
      "        repo_id: 7\n        uses:\n            - 'actions/foo@v1'\n",
    )
    .replace(
      "dependencies:\n",
      `dependencies:\n    'actions/foo@v1':\n        ref: 'v1'\n        commit: 'sha1-${FOO_TAG}'\n        repo_id: 12\n`,
    );
  assert.match(after, /uses:\n {12}- 'actions\/foo@v1'/u);
  assertRejected(
    verify({
      after,
      stubs: {
        curl: githubApi({
          repositories: { ...REPOSITORIES, "actions/foo": { id: 12 } },
          releases: {
            ...RELEASES,
            "actions/foo/releases/tags/v1": released(30),
          },
        }),
      },
    }),
    "actions/checkout@v7: its uses are not what its action file declares at that commit",
  );
});

test("only the lock comparison sees the guard's token, which the action passes to verify-sync alone", () => {
  const probe = path.join(makeTemporaryDirectory("managed-files-token-"), "seen");
  const engine = ENGINE.replace(
    "case $1 in",
    `printf 'engine %s %s\\n' "\${GH_TOKEN-none}" "\${LOCK_CHANGES_TOKEN-none}" >>${JSON.stringify(probe)}\ncase $1 in`,
  );
  const curl = githubApi().replace(
    "const path =",
    `require("node:fs").appendFileSync(${JSON.stringify(probe)}, "curl " + require("node:fs").readFileSync(0, "utf8").includes("Bearer fixture-token") + "\\n");\nconst path =`,
  );
  const result = verify({
    after: lock({ checkout: CHECKOUT_TAG }),
    engine,
    stubs: { curl },
    extraEnv: { LOCK_CHANGES_TOKEN: "fixture-token" },
  });
  assert.equal(result.status, 0, result.stderr);
  const seen = fs.readFileSync(probe, "utf8").trim().split("\n");
  assert.ok(seen.includes("curl true"), seen.join("\n"));
  assert.ok(!seen.includes("curl false"), seen.join("\n"));
  assert.ok(
    seen.some((line) => line.startsWith("engine ")),
    seen.join("\n"),
  );
  for (const line of seen.filter((entry) => entry.startsWith("engine "))) {
    assert.equal(line, "engine none none");
  }
  const actionText = fs.readFileSync(
    path.join(__dirname, "..", "actions", "check-managed-files", "action.yml"),
    "utf8",
  );
  assert.equal(
    actionText.match(/^ {8}LOCK_CHANGES_TOKEN: \$\{\{ inputs\.github-token \}\}$/gmu)?.length,
    2,
  );
  assert.doesNotMatch(actionText, /^ {8}GH_TOKEN:/mu);
});

test("a sync PR that moves an official action whose repository moved, or is another, fails, named", () => {
  for (const [found, problem] of [
    ["moved", "its repository moved to another name"],
    [{ id: 8 }, "its repository is not the one the lock records"],
  ]) {
    assertRejected(
      verify({
        after: lock({ checkout: CHECKOUT_TAG }),
        stubs: {
          curl: githubApi({
            repositories: { ...REPOSITORIES, "actions/checkout": found },
          }),
        },
      }),
      `actions/checkout@v7: ${problem}`,
    );
  }
});

test("a sync PR that moves an official action anywhere but its tag's commit fails, named", () => {
  for (const to of [CHECKOUT_UNTAGGED, NEW]) {
    assertRejected(
      verify({ after: lock({ checkout: to }) }),
      `actions/checkout@v7: sha1-${OLD} -> sha1-${to} is not the commit its tag points to`,
    );
  }
});

test("a sync PR that locks ci-workflows to anything but a later commit on its main fails, named", () => {
  for (const [from, to] of [
    [CI_OLD, CI_UNMERGED],
    [CI_OLD, NEW],
    [CI_NEW, CI_OLD],
  ]) {
    assertRejected(
      verify({ before: lock({ ci: from }), after: lock({ ci: to }) }),
      `melodic-software/ci-workflows@main: sha1-${from} -> sha1-${to} is not an advance on main`,
    );
  }
});

test("a ci-workflows main that cannot be fetched fails the check", () => {
  const result = verify({
    after: lock({ ci: CI_NEW }),
    upstream: path.join(ciWorkflows, "absent"),
    stubs: { sleep: "#!/bin/sh\n" },
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /::error::.*git fetch of ci-workflows main failed/u);
});

test("a sync PR that hides another lock change from this reader fails", () => {
  const shown = lock({ ci: CI_NEW });
  const hidden = lock({ ci: CI_NEW, checkout: NEW }).replaceAll("\n", "\r");
  for (const [line, after] of [
    [1, `# note\r${hidden}---\r\n${shown}`],
    [10, lock({ ci: CI_NEW, repoId: "07" })],
  ]) {
    assertRejected(
      verify({ after }),
      `the locks could not be compared: lock.head line ${line} is not one gh-actions-lock writes`,
    );
  }
});

test("a sync PR that adds, deletes or breaks the lock fails", () => {
  assertRejected(
    verify({ before: null, after: lock() }),
    `not a managed destination for ${TARGET}`,
  );
  assertRejected(verify({ after: null }), "deleted; sync never deletes");
  const broken = verify({ after: "dependencies: [\n" });
  assert.equal(broken.status, 1, broken.stderr);
  assert.match(broken.stderr, /the locks could not be compared/u);
});

test("a comparison that dies without a word fails", () => {
  assertRejected(
    verify({
      after: lock({ ci: CI_NEW }),
      stubs: { node: "#!/bin/sh\nexit 137\n" },
    }),
    "could not be compared with the merge base",
  );
});

test("a sync PR that adds a managed workflow may register it in actions.lock", () => {
  const added = ".github/workflows/pr-automerge-dependabot-hosted.yml";
  const addedContent =
    "jobs:\n  a:\n    uses: melodic-software/ci-workflows/.github/workflows/pr-automerge-dependabot.yml@main\n";
  const withAddedWorkflow = lock({ ci: CI_NEW }).replace(
    "dependencies:\n",
    `    '${added}':\n        - 'melodic-software/ci-workflows@main'\ndependencies:\n`,
  );
  const engine = `#!/usr/bin/env bash
case $1 in
  dest-paths) printf '%s\\n' managed.txt '${added}' ;;
  apply)
    while (($#)); do
      if [[ $1 == --target-root ]]; then
        echo v2 >"$2/managed.txt"
        mkdir -p "$2/.github/workflows"
        cat <<'WORKFLOW_EOF' >"$2/${added}"
${addedContent.trimEnd()}
WORKFLOW_EOF
      fi
      shift
    done
    ;;
esac
`;
  const result = verify({
    after: withAddedWorkflow,
    engine,
    headFiles: { [added]: addedContent },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const rejectedUnmanaged = verify({
    after: withAddedWorkflow,
  });
  assertRejected(rejectedUnmanaged, "lines outside dependencies changed");
});

test("a sync PR that renames a managed workflow may rename it in actions.lock", () => {
  const retired = ".github/workflows/on-review-hosted.yml";
  const renamed = ".github/workflows/on-review.yml";
  const entry = (name) => lock().replace("dependencies:\n", `    '${name}': []\ndependencies:\n`);
  const engine = (paths) => `#!/usr/bin/env bash
case $1 in
  dest-paths) printf '%s\\n' managed.txt '${renamed}' ;;
  retired-paths) printf '%s\\n' ${paths} ;;
  apply) while (($#)); do [[ $1 == --target-root ]] && echo v2 >"$2/managed.txt"; shift; done ;;
esac
`;
  const change = {
    before: entry(retired),
    after: entry(renamed),
    targetFiles: { [retired]: "on: push\n" },
    headFiles: { [retired]: null, [renamed]: "on: push\n" },
  };
  const result = verify({ ...change, engine: engine(`'${retired}'`) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assertRejected(verify({ ...change, engine: engine("''") }), "lines outside dependencies changed");
});

test("a sync PR that changes a managed workflow may change its actions in actions.lock", () => {
  const review = ".github/workflows/on-review.yml";
  const entry = (uses) =>
    lock().replace("dependencies:\n", `    '${review}':${uses}\ndependencies:\n`);
  const oldContent = "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v7\n";
  const newContent =
    "jobs:\n  a:\n    uses: melodic-software/ci-workflows/.github/workflows/review.yml@main\n";
  const engine = `#!/usr/bin/env bash
case $1 in
  dest-paths) printf '%s\\n' managed.txt '${review}' ;;
  apply)
    while (($#)); do
      if [[ $1 == --target-root ]]; then
        echo v2 >"$2/managed.txt"
        printf '%b' '${newContent.replaceAll("\n", "\\n")}' >"$2/${review}"
      fi
      shift
    done
    ;;
esac
`;
  const locks = { before: entry("\n        - 'actions/checkout@v7'"), after: entry(" []") };
  const change = {
    ...locks,
    targetFiles: { [review]: oldContent },
    headFiles: { [review]: newContent },
  };
  const result = verify({ ...change, engine });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assertRejected(verify(change), "lines outside dependencies changed");
  assertRejected(
    verify({ ...locks, engine, targetFiles: { [review]: newContent } }),
    "lines outside dependencies changed",
  );
});
