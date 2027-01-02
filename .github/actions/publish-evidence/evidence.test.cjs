"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("#scripts/workflow-yaml");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const SCRIPT = path.join(__dirname, "evidence.sh");
const { steps } = parseWorkflow(fs.readFileSync(path.join(__dirname, "action.yml"), "utf8")).runs;
const expr = (body) => `\${{ ${body} }}`;
const step = (id) => steps.find((candidate) => candidate.id === id);

function runStage(files, prNumber = "42", findProgram = "") {
  const root = makeTemporaryDirectory("evidence-");
  const handover = path.join(root, "handover");
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(handover, file)), { recursive: true });
    fs.writeFileSync(path.join(handover, file), "media");
  }
  const output = path.join(root, "output");
  fs.writeFileSync(output, "");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  if (findProgram) fs.writeFileSync(path.join(bin, "find"), findProgram, { mode: 0o755 });
  const run = spawnSync("bash", [SCRIPT, "stage"], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
      PR_NUMBER: prNumber,
      HANDOVER_DIR: handover,
      SETTINGS: '{"retentionDays":60}',
    },
  });
  return { ...run, output: fs.readFileSync(output, "utf8") };
}

function stage(files, prNumber) {
  const run = runStage(files, prNumber);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.output.split("\n").filter(Boolean);
  return Object.fromEntries(lines.map((line) => line.split("=")));
}

test("a file that is no video or image by its name stops the upload", () => {
  for (const files of [
    ["page.html"],
    ["noextension"],
    ["clip.webm", "page.html"],
    ["a.png\npath=/etc/x.png"],
    ["a.x\npath=y"],
  ]) {
    const run = runStage(files);
    assert.notEqual(run.status, 0, files.join());
    assert.equal(run.output, "");
    assert.match(run.stderr, /::warning::/u);
  }
});

test("one file is uploaded unzipped under a name from the pull request number", () => {
  for (const [file, name] of [
    ["a/clip.webm", "pr-42-evidence.webm"],
    ["clip.mp4", "pr-42-evidence.mp4"],
    ["shot.png", "pr-42-evidence.png"],
    [".hidden/photo.jpeg", "pr-42-evidence.jpg"],
  ]) {
    const outputs = stage([file]);
    assert.equal(outputs.name, name);
    assert.equal(outputs.archive, "false");
    assert.equal(outputs["retention-days"], "60");
    assert.equal(path.basename(outputs.path), name);
    assert.ok(fs.existsSync(outputs.path));
  }
});

test("several files go into one ZIP", () => {
  const outputs = stage(["a/clip.webm", "shot.png"]);
  assert.equal(outputs.name, "pr-42-evidence");
  assert.equal(outputs.archive, "true");
});

test("a find that cannot list the recording fails the step", () => {
  const run = runStage(["shot.png"], "42", "#!/bin/sh\nexit 1\n");
  assert.notEqual(run.status, 0);
  assert.equal(run.output, "");
  assert.match(run.stdout, /::error::publish-evidence: find could not list/u);
});

test("no recording means no upload and no document", () => {
  assert.deepEqual(stage([]), {});
  assert.deepEqual(stage(["shot.png"], ""), {});
  assert.equal(step("scan").if, expr("steps.stage.outputs.path != ''"));
  assert.equal(step("upload").if, expr("steps.scan.outputs.clean == 'true'"));
  assert.equal(step("document").if, expr("steps.upload.outcome == 'success'"));
  assert.equal(step("publish").if, expr("steps.document.outcome == 'success'"));
});

test("a run that handed no recording over is no failure of the download", () => {
  const { name, pattern } = step("download").with;
  assert.equal(name, undefined, "a missing artifact of an exact name is an error");
  assert.equal(pattern, expr("steps.handover.outputs.name"));
});

test("a repeated job overwrites the upload, and a failing step only warns", () => {
  assert.equal(step("upload").with.overwrite, true);
  assert.equal(step("upload").with["retention-days"], expr("steps.stage.outputs.retention-days"));
  for (const id of ["handover", "download", "stage", "scan", "upload", "document", "publish"]) {
    assert.equal(step(id)["continue-on-error"], true, id);
  }
  const warn = (outcome) =>
    spawnSync("bash", ["-e", "-c", steps.at(-1).run], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, STEPS: JSON.stringify({ upload: { outcome, outputs: {} } }) },
    });
  assert.match(warn("failure").stdout, /::warning::/u);
  for (const outcome of ["success", "skipped"]) {
    assert.deepEqual([warn(outcome).status, warn(outcome).stdout], [0, ""], outcome);
  }
});

test("the hand-over name matches the one that upload-agent-media gives", () => {
  const output = path.join(makeTemporaryDirectory("evidence-name-"), "output");
  spawnSync("bash", ["-c", step("handover").run], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      SOURCE: "automation-structured-output-ad-hoc-draft-p0-primary-2.json",
    },
  });
  assert.equal(
    fs.readFileSync(output, "utf8"),
    "name=automation-media-ad-hoc-draft-p0-primary-2\n",
  );
  const handover = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../upload-agent-media/action.yml"), "utf8"),
  ).runs.steps.at(-1).with;
  assert.equal(
    handover.name,
    `automation-media-${expr("env.LANE_LEG_JOB_ID")}-${expr("github.run_attempt")}`,
  );
  assert.equal(handover["retention-days"], 7);
});

function document(ghScript, env = {}) {
  const root = makeTemporaryDirectory("evidence-document-");
  fs.writeFileSync(path.join(root, "gh"), `#!/usr/bin/env bash\n${ghScript}\n`, { mode: 0o755 });
  const body = path.join(root, "body.md");
  const run = spawnSync("bash", [SCRIPT, "document"], {
    encoding: "utf8",
    env: {
      PATH: `${root}:${process.env.PATH}`,
      ARTIFACT_ID: "7",
      ARTIFACT_URL: "https://example.test/artifacts/7",
      COMMIT: "abc123",
      RETENTION_DAYS: "90",
      REPOSITORY: "o/r",
      BODY_FILE: body,
      SETTINGS: '{"retentionDaysAfterClose":7}',
      CONTENTS_TOKEN: "job-token",
      GH_TOKEN: "pull-request-token",
      ...env,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  return { body: fs.readFileSync(body, "utf8"), stderr: run.stderr };
}

test("the document shows the link, the commit, and the expiry date from the API", () => {
  const { body } = document("echo 2027-01-30T10:00:00Z");
  assert.match(body, /\(https:\/\/example\.test\/artifacts\/7\)/u);
  assert.match(body, /Commit shown: abc123/u);
  assert.match(body, /Expires: 2027-01-30\n/u);
});

const DELETING_WORKFLOW = ".github/workflows/maintenance-delete-evidence.yml";
const ghWithDeletingWorkflow = (answer) => `case "$*" in
  *repos/o/r/contents/${DELETING_WORKFLOW})
    [[ $GH_TOKEN == job-token ]] || exit 9
    ${answer} ;;
  *) echo 2027-01-30T10:00:00Z ;;
esac`;

test("the document says when the evidence is deleted if the repository has the workflow that deletes it", () => {
  for (const [days, text] of [
    [0, "by the first daily run after the pull request closes"],
    [1, "by the first daily run at least 1 day after the pull request closes"],
    [7, "by the first daily run at least 7 days after the pull request closes"],
  ]) {
    const SETTINGS = JSON.stringify({ retentionDaysAfterClose: days });
    const { body, stderr } = document(ghWithDeletingWorkflow("exit 0"), { SETTINGS });
    assert.ok(body.endsWith(`- Expires: 2027-01-30\n- Deleted: ${text}\n`), body);
    assert.equal(stderr, "");
  }
  assert.ok(fs.existsSync(path.join(__dirname, "../../..", DELETING_WORKFLOW)));
  const { env } = step("document");
  assert.equal(env.SETTINGS, expr("inputs.settings"));
  assert.equal(env.CONTENTS_TOKEN, expr("github.token"));
});

test("without that workflow, or when it cannot be looked up, the document names only the expiry date", () => {
  const missing = document(ghWithDeletingWorkflow('echo "gh: Not Found (HTTP 404)" >&2; exit 1'));
  assert.ok(missing.body.endsWith("- Expires: 2027-01-30\n"), missing.body);
  assert.equal(missing.stderr, "");
  const failed = document(ghWithDeletingWorkflow('echo "gh: Server Error (HTTP 500)" >&2; exit 1'));
  assert.ok(failed.body.endsWith("- Expires: 2027-01-30\n"), failed.body);
  assert.match(failed.stderr, /::warning::.*HTTP 500/u);
});

test("an expiry date that cannot be read gives a warning and is not guessed", () => {
  const { body, stderr } = document("exit 1");
  assert.match(body, /Expires: unknown \(requested: 90 days/u);
  assert.match(stderr, /::warning::/u);
});

const ROOT = path.join(__dirname, "../../..");
const parse = (file) => parseWorkflow(fs.readFileSync(path.join(ROOT, file), "utf8"));
const callOf = (list) => list.find((entry) => entry.uses?.endsWith("/publish-evidence"));

test("each publishing workflow passes the settings, the recording and the commit on", () => {
  const adHoc = parse(".github/workflows/ad-hoc-agent.yml").jobs;
  const work = parse(".github/workflows/implement-work-item.yml").jobs;
  const unblock = parse(".github/workflows/unblock-pull-request.yml").jobs;
  for (const job of [
    adHoc["resolve-ad-hoc"],
    work["select-work-slot"],
    unblock["resolve-unblock"],
  ]) {
    assert.equal(job.outputs.evidence, expr("steps.config.outputs.evidence"));
  }
  const calls = [
    callOf(parse(".github/actions/run-ad-hoc-agent-ops/action.yml").runs.steps),
    callOf(parse(".github/actions/publish-work-item/action.yml").runs.steps),
    callOf(parse(".github/actions/publish-unblock-result/action.yml").runs.steps),
  ];
  assert.deepEqual(
    calls.map((call) => call.with.settings),
    [
      expr("inputs.evidence"),
      expr("steps.opts.outputs.evidence"),
      expr("steps.opts.outputs.evidence"),
    ],
  );
  assert.deepEqual(
    calls.map((call) => call.if),
    [
      expr("!cancelled() && inputs.operation == 'publish'"),
      expr("!cancelled() && steps.opts.outputs.pushed == 'true'"),
      expr(
        "!cancelled() && (steps.opts.outputs.patch-name == '' || steps.opts.outputs.pushed == 'true')",
      ),
    ],
  );
  const publish = adHoc["publish-ad-hoc-result"].steps.find(({ id }) => id === "publish").with;
  assert.equal(publish.evidence, expr("needs.resolve-ad-hoc.outputs.evidence"));
  assert.equal(publish.commit, expr("needs.push-ad-hoc-draft.outputs.head-sha"));
  assert.match(publish["structured-output-artifact"], /run-ad-hoc-agent\.outputs/u);
  for (const call of calls) {
    assert.equal(call["continue-on-error"], true);
    for (const input of Object.keys(parse(".github/actions/publish-evidence/action.yml").inputs)) {
      assert.match(call.with[input], /outputs|inputs/u, input);
    }
  }
  const options = parse(".github/actions/resolve-workflow-options/action.yml").outputs;
  assert.equal(options.evidence.value, expr("steps.resolve.outputs.evidence"));
  assert.equal(options.commit.value, expr("steps.resolve.outputs.commit"));
  const packed = JSON.stringify(work);
  assert.match(packed, /"evidence\\":\{\d+\}/u);
  assert.match(packed, /toJSON\(needs\.select-work-slot\.outputs\.evidence\)/u);
  assert.match(JSON.stringify(unblock), /toJSON\(needs\.resolve-unblock\.outputs\)/u);
});

test("missing settings fail and are not guessed", () => {
  const root = makeTemporaryDirectory("evidence-settings-");
  fs.writeFileSync(path.join(root, "clip.webm"), "media");
  const run = spawnSync("bash", [SCRIPT, "stage"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: path.join(root, "output"),
      PR_NUMBER: "42",
      HANDOVER_DIR: root,
      SETTINGS: "",
    },
  });
  assert.notEqual(run.status, 0);
});
