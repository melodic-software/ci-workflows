"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const action = fs.readFileSync(
  path.join(__dirname, "..", "actions", "check-managed-files", "action.yml"),
  "utf8",
);

const modeScriptPath = path.join(
  __dirname,
  "..",
  "actions",
  "check-managed-files",
  "select-mode.sh",
);
const modeScript = fs.readFileSync(modeScriptPath, "utf8");

test("the mode step delegates to select-mode.sh", () => {
  const { steps } = parseWorkflow(action).runs;
  const modeStep = steps.find((s) => s.id === "mode");
  assert.ok(modeStep, "mode step not found");
  assert.equal(modeStep.run.trim(), 'bash "$GITHUB_ACTION_PATH/select-mode.sh"');
});

const SYNC_PR = {
  PR_AUTHOR: "melodic-standards-sync[bot]",
  PR_HEAD_REF: "chore/standards-sync",
  PR_HEAD_REPO: "melodic-software/claude-code-plugins",
  PR_BASE_REPO: "melodic-software/claude-code-plugins",
};

function modeOutputs(overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-files-mode-"));
  const output = path.join(dir, "out");
  try {
    execFileSync("bash", [modeScriptPath], {
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        ...SYNC_PR,
        ...overrides,
        GITHUB_OUTPUT: output,
      },
      stdio: "pipe",
    });
    return Object.fromEntries(
      fs
        .readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(/=(.*)/su).slice(0, 2)),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mode(overrides) {
  return `mode=${modeOutputs(overrides).mode}`;
}

test("a PR meeting all three sync conditions is verified, not skipped", () => {
  assert.equal(mode({}), "mode=sync");
});

test("a sync-App PR from another branch gets the hand-edit check", () => {
  assert.equal(mode({ PR_HEAD_REF: "chore/other" }), "mode=hand-edit");
});

test("a sync-App PR from a fork gets the hand-edit check", () => {
  assert.equal(mode({ PR_HEAD_REPO: "someone/claude-code-plugins" }), "mode=hand-edit");
});

test("a missing head repository never counts as same-repo", () => {
  assert.equal(mode({ PR_HEAD_REPO: "", PR_BASE_REPO: "" }), "mode=hand-edit");
});

test("the sync branch opened by anyone else gets the hand-edit check", () => {
  assert.equal(mode({ PR_AUTHOR: "some-contributor" }), "mode=hand-edit");
});

test("a user login matching the App name without [bot] is not sync", () => {
  assert.equal(
    mode({
      PR_AUTHOR: "melodic-standards-sync",
    }),
    "mode=hand-edit",
  );
});

test("a non-PR run is not sync", () => {
  assert.equal(
    mode({
      PR_AUTHOR: "",
      PR_HEAD_REF: "",
      PR_HEAD_REPO: "",
      PR_BASE_REPO: "",
    }),
    "mode=hand-edit",
  );
});

const DEPENDABOT_PR = {
  PR_AUTHOR: "dependabot[bot]",
  PR_AUTHOR_ID: "49699333",
  PR_HEAD_REF: "dependabot/github_actions/actions/checkout-7.0.2",
};

test("a Dependabot PR is a candidate for its commit check, never skipped outright", () => {
  assert.equal(mode(DEPENDABOT_PR), "mode=dependabot");
});

test("the dependabot[bot] login under another account id is not a candidate", () => {
  assert.equal(mode({ ...DEPENDABOT_PR, PR_AUTHOR_ID: "12345" }), "mode=hand-edit");
});

test("a user login named dependabot without [bot] is not a candidate", () => {
  assert.equal(mode({ ...DEPENDABOT_PR, PR_AUTHOR: "dependabot" }), "mode=hand-edit");
});

test("a merge_group run hands the group to the merge-group step", () => {
  for (const pr of [{}, DEPENDABOT_PR, { PR_AUTHOR: "" }]) {
    assert.equal(mode({ ...pr, GITHUB_EVENT_NAME: "merge_group" }), "mode=merge-group");
  }
});

test("merge-group.cjs selects the same mode as the mode step", () => {
  const { selectMode } = require("../actions/check-managed-files/merge-group.cjs");
  const cases = [
    {},
    { PR_HEAD_REF: "chore/other" },
    { PR_HEAD_REPO: "someone/claude-code-plugins" },
    { PR_HEAD_REPO: "", PR_BASE_REPO: "" },
    { PR_AUTHOR: "some-contributor" },
    { PR_AUTHOR: "melodic-standards-sync" },
    DEPENDABOT_PR,
    { ...DEPENDABOT_PR, PR_AUTHOR_ID: "12345" },
    { ...DEPENDABOT_PR, PR_AUTHOR: "dependabot" },
    { ...SYNC_PR, PR_AUTHOR: "dependabot[bot]", PR_AUTHOR_ID: "49699333" },
  ];
  for (const overrides of cases) {
    const env = { PR_AUTHOR_ID: "", ...SYNC_PR, ...overrides };
    const pr = {
      user: {
        login: env.PR_AUTHOR,
        id: env.PR_AUTHOR_ID === "" ? undefined : Number(env.PR_AUTHOR_ID),
      },
      head: { ref: env.PR_HEAD_REF, repo: { full_name: env.PR_HEAD_REPO } },
      base: { repo: { full_name: env.PR_BASE_REPO } },
    };
    assert.equal(`mode=${selectMode(pr)}`, mode(env), JSON.stringify(overrides));
  }
});

test("the mode step never selects skip itself", () => {
  assert.doesNotMatch(modeScript, /mode=skip/u);
});

test("verification steps run only in sync mode and no step skips it", () => {
  const steps = action.split(/^ {4}- name: /mu).slice(1);
  const gate = (name) => steps.find((s) => s.startsWith(name))?.match(/^ {6}if: (.*)$/mu)?.[1];
  assert.equal(gate("Verify sync PR commits"), "steps.mode.outputs.mode == 'sync'");
  assert.equal(
    gate("Verify sync PR content against standards"),
    "steps.mode.outputs.mode == 'sync'",
  );
  assert.equal(gate("Verify Dependabot PR commits"), "steps.mode.outputs.mode == 'dependabot'");
  assert.equal(
    gate("Reject hand-edits of managed files"),
    "(steps.dependabot.outputs.mode || steps.mode.outputs.mode) == 'hand-edit'",
  );
  assert.equal(
    gate("List the pull request's changed files"),
    "(steps.dependabot.outputs.mode || steps.mode.outputs.mode) == 'hand-edit' && steps.mode.outputs.can-list-files == 'true'",
  );
  assert.equal(
    gate("Map the merge group to its pull requests"),
    "steps.mode.outputs.mode == 'merge-group'",
  );
  assert.equal(
    gate("Reject hand-edits in the merge group's pull requests"),
    "steps.group.outputs.mode == 'hand-edit'",
  );
  assert.equal(
    gate("Verify the queued sync PR content against standards"),
    "steps.group.outputs.mode == 'sync'",
  );
  for (const name of ["Check out standards manifest source", "Detect the engine flavor"]) {
    assert.equal(
      gate(name),
      "(steps.group.outputs.mode || steps.dependabot.outputs.mode || steps.mode.outputs.mode) != 'skip'",
    );
  }
});

test("the action checks out the repository under check, in full, before the merge-group diff and the standards source", () => {
  const { steps } = parseWorkflow(action).runs;
  const at = (name) => steps.findIndex((s) => s.name === name);
  const consumer = at("Check out the repository under check");
  assert.ok(consumer >= 0, "consumer checkout step not found");
  assert.ok(consumer < at("Map the merge group to its pull requests"));
  assert.ok(consumer < at("Check out standards manifest source"));
  const checkouts = steps.filter((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
  assert.deepEqual(
    checkouts.map((s) => [s.name, s.if, s.with]),
    [
      [
        "Check out the files that link to standards",
        "steps.link.outputs.touched == 'true'",
        {
          repository: `\${{ inputs.repository }}`,
          ref: `\${{ inputs.head-ref }}`,
          path: ".managed-files-guard-head",
          "sparse-checkout": "/AGENTS.md\n/CLAUDE.md\n/automation.json\nsource-control.yaml\n",
          "sparse-checkout-cone-mode": false,
          "persist-credentials": false,
        },
      ],
      [
        "Check out the repository under check",
        "(steps.dependabot.outputs.mode || steps.mode.outputs.mode) != 'skip' && steps.files.outputs.paths-file == ''",
        {
          repository: `\${{ inputs.repository }}`,
          ref: `\${{ inputs.head-ref }}`,
          "fetch-depth": 0,
          clean: false,
          "persist-credentials": false,
        },
      ],
      [
        "Check out standards manifest source",
        "(steps.group.outputs.mode || steps.dependabot.outputs.mode || steps.mode.outputs.mode) != 'skip'",
        {
          repository: "melodic-software/standards",
          ref: `\${{ (steps.group.outputs.mode || steps.mode.outputs.mode) == 'sync' && 'main' || inputs.standards-ref }}`,
          path: ".managed-files-guard-standards",
          "fetch-depth": `\${{ (steps.group.outputs.mode || steps.mode.outputs.mode) == 'sync' && '0' || '1' }}`,
          "persist-credentials": false,
        },
      ],
    ],
  );
});

test("the sync source is checked out before any step runs code of standards", () => {
  const { steps } = parseWorkflow(action).runs;
  const at = (name) => steps.findIndex((s) => s.name === name);
  const move = at("Move standards to the commit the sync PR was made from");
  assert.equal(steps[move].if, "(steps.group.outputs.mode || steps.mode.outputs.mode) == 'sync'");
  assert.equal(
    steps[move].env.SYNC_SOURCE,
    `\${{ steps.group.outputs.sync-source || steps.commits.outputs.sync-source }}`,
  );
  assert.equal(
    steps[move].env.BASE_REF,
    `\${{ github.event.merge_group.base_sha || inputs.base-ref }}`,
  );
  assert.equal(move, at("Check out standards manifest source") + 1);
  assert.equal(move, at("Detect the engine flavor") - 1);
});

test("the last step removes every checkout the guard adds, also after a failure, so later checks do not read it", () => {
  const { steps } = parseWorkflow(action).runs;
  const last = steps.at(-1);
  assert.equal(last.if, `\${{ always() }}`);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "managed-files-"));
  try {
    fs.writeFileSync(path.join(workspace, "tracked"), "");
    const checkouts = steps.map((s) => s.with?.path).filter(Boolean);
    assert.ok(checkouts.length > 0);
    for (const checkout of checkouts) {
      fs.mkdirSync(path.join(workspace, checkout, ".github"), {
        recursive: true,
      });
    }
    execFileSync("bash", ["-e", "-o", "pipefail", "-c", last.run], {
      env: { ...process.env, GITHUB_WORKSPACE: workspace },
    });
    assert.deepEqual(fs.readdirSync(workspace), ["tracked"]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("select-mode.sh enables API file listing only for same-repo matching PR refs", () => {
  const baseEnv = {
    GITHUB_EVENT_NAME: "pull_request",
    INPUT_REPOSITORY: "melodic-software/ci-workflows",
    EVENT_REPOSITORY: "melodic-software/ci-workflows",
    INPUT_BASE_REF: "aaa",
    PR_BASE_SHA: "aaa",
    INPUT_HEAD_REF: "bbb",
    PR_HEAD_SHA: "bbb",
  };
  assert.equal(modeOutputs(baseEnv)["can-list-files"], "true");
  assert.equal(
    modeOutputs({ ...baseEnv, GITHUB_EVENT_NAME: "merge_group" })["can-list-files"],
    "false",
  );
  assert.equal(
    modeOutputs({ ...baseEnv, INPUT_REPOSITORY: "other/repo" })["can-list-files"],
    "false",
  );
  assert.equal(modeOutputs({ ...baseEnv, INPUT_BASE_REF: "ccc" })["can-list-files"], "false");
  assert.equal(modeOutputs({ ...baseEnv, INPUT_HEAD_REF: "ddd" })["can-list-files"], "false");
});

test("the hand-edit check reads the API file list when there is one and the clone otherwise", () => {
  const { steps } = parseWorkflow(action).runs;
  const at = (name) => steps.findIndex((s) => s.name === name);
  const list = at("List the pull request's changed files");
  assert.ok(list >= 0, "file-list step not found");
  assert.equal(steps[list].id, "files");
  assert.ok(list < at("Check out the repository under check"));
  const reject = steps[at("Reject hand-edits of managed files")];
  assert.equal(reject.env.CHANGED_PATHS_FILE, `\${{ steps.files.outputs.paths-file }}`);
});

test("a change to a file that links to standards gets that file checked out, and any other change does not", () => {
  const { steps } = parseWorkflow(action).runs;
  const link = steps.find((s) => s.id === "link");
  assert.equal(link.if, "steps.files.outputs.paths-file != ''");
  assert.equal(
    steps.find((s) => s.name === "Reject hand-edits of managed files").env.HEAD_TREE,
    `\${{ github.workspace }}\${{ steps.link.outputs.touched == 'true' && '/.managed-files-guard-head' || '' }}`,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-files-link-"));
  const file = path.join(dir, "paths");
  const touched = (...paths) => {
    fs.writeFileSync(file, paths.map((p) => `${p}\0`).join(""));
    return execFileSync(
      "bash",
      [path.join(path.dirname(modeScriptPath), "standards-link.sh"), "touched", file],
      { encoding: "utf8" },
    ).trim();
  };
  try {
    for (const name of [
      "automation.json",
      "docs/conventions/source-control.yaml",
      "other/source-control.yaml",
      "source-control.yaml",
      "AGENTS.md",
      "CLAUDE.md",
    ]) {
      assert.equal(touched("a.txt", name), "true", name);
    }
    for (const paths of [
      [],
      ["a.txt"],
      ["docs/AGENTS.md"],
      ["docs/automation.json"],
      ["docs/my-source-control.yaml"],
      ["source-control.yaml/x"],
    ]) {
      assert.equal(touched(...paths), "false", paths.join());
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
