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
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(handover, file)), { recursive: true });
    fs.writeFileSync(path.join(handover, file), content);
  }
  const output = path.join(root, "output");
  fs.writeFileSync(output, "");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  if (findProgram) fs.writeFileSync(path.join(bin, "find"), findProgram, { mode: 0o755 });
  const run = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
      PR_NUMBER: prNumber,
      HANDOVER_DIR: handover,
    },
  });
  return { ...run, output: fs.readFileSync(output, "utf8") };
}

function stage(files, prNumber) {
  const { status, stderr, output } = runStage(files, prNumber);
  assert.equal(status, 0, stderr);
  if (output === "") return { stderr };
  const [, folder, bodyFile, attach] =
    /^path=(.+)\nbody-file=(.+)\nattach<<END_OF_PATHS\n(.+)\nEND_OF_PATHS\n$/su.exec(output);
  return { stderr, folder, body: fs.readFileSync(bodyFile, "utf8"), attach: attach.split("\n") };
}

test("a file that is no video or image by its name stops the publication", () => {
  for (const files of [
    ["page.html"],
    ["noextension"],
    ["clip.webm", "page.html"],
    ["a.png\npath=/etc/x.png"],
    ["a.x\npath=y"],
  ]) {
    const run = runStage(Object.fromEntries(files.map((file) => [file, "media"])));
    assert.notEqual(run.status, 0, files.join());
    assert.equal(run.output, "");
    assert.match(run.stderr, /::warning::/u);
  }
});

test("the document shows each video and image under its name, without an expiry date or a commit", () => {
  const { folder, body, attach, stderr } = stage({
    "a/clip.webm": "video",
    ".hidden/photo.jpeg": "photo",
    "shot.png": "shot",
  });
  assert.equal(stderr, "");
  assert.deepEqual(
    attach,
    ["1.jpeg", "2.webm", "3.png"].map((name) => path.join(folder, name)),
  );
  assert.deepEqual(
    attach.map((file) => fs.readFileSync(file, "utf8")),
    ["photo", "video", "shot"],
  );
  assert.equal(
    body,
    [
      "Recorded by the agent.",
      "`.hidden/photo.jpeg`",
      "![.hidden/photo.jpeg](./1.jpeg)",
      "`a/clip.webm`",
      "![](./2.webm)",
      "`shot.png`",
      "![shot.png](./3.png)\n",
    ].join("\n\n"),
  );
});

test("a file name cannot add Markdown to the document", () => {
  const { body } = stage({ "`@team` ](x) <b>#1.png": "shot" });
  assert.match(body, /^!\[__team_ __x_ _b__1\.png\]\(\.\/1\.png\)$/mu);
  assert.doesNotMatch(body, /[@<#]/u);
});

test("files that GitHub refuses do not stop the others, and the log says so", () => {
  const large = Buffer.alloc(10 * 1024 * 1024 + 1);
  const mixed = stage({ "large.png": large, "large.webm": large, "shot.png": "shot" });
  assert.deepEqual(
    mixed.attach.map((file) => path.basename(file)),
    ["1.webm", "2.png"],
  );
  assert.match(mixed.stderr, /::warning::1 of the agent's/u);

  const names = Array.from({ length: 52 }, (_, index) => [`${index}.png`, "shot"]);
  const many = stage(Object.fromEntries(names));
  assert.equal(many.attach.length, 50);
  assert.match(many.stderr, /::warning::2 of the agent's/u);

  assert.equal(stage({ "large.png": large }).attach, undefined);
});

test("a find that cannot list the recording fails the step", () => {
  const run = runStage({ "shot.png": "shot" }, "42", "#!/bin/sh\nexit 1\n");
  assert.notEqual(run.status, 0);
  assert.equal(run.output, "");
  assert.match(run.stdout, /::error::publish-evidence: find could not list/u);
});

test("no recording means no document", () => {
  assert.equal(stage({}).attach, undefined);
  assert.equal(stage({ "shot.png": "shot" }, "").attach, undefined);
});

test("a recording is published only after the credential scan found it clean", () => {
  assert.equal(step("scan").uses, "$/.github/actions/scan-upload");
  assert.equal(step("scan").if, expr("steps.stage.outputs.path != ''"));
  assert.equal(step("scan").with.path, expr("steps.stage.outputs.path"));
  assert.ok(steps.indexOf(step("scan")) < steps.indexOf(step("publish")));
  assert.equal(step("publish").if, expr("steps.scan.outputs.clean == 'true'"));

  const scan = (content) => {
    const { folder, body, attach } = stage({ "clip.webm": content });
    for (const file of attach) assert.equal(path.dirname(file), folder);
    assert.notEqual(body, "");
    const output = path.join(folder, "..", "scan-output");
    spawnSync("node", [path.join(__dirname, "../scan-upload/scan.cjs")], {
      env: { PATH: process.env.PATH, SCAN_PATHS: folder, GITHUB_OUTPUT: output },
    });
    return fs.existsSync(output) && fs.readFileSync(output, "utf8");
  };
  assert.equal(scan("video"), "clean=true\n");
  assert.equal(scan(`video ghp_${"a1B2".repeat(9)}`), false);
});

test("the files go into the pull request artifact, which carries the commit in its own field", () => {
  assert.equal(step("publish").uses, "$/.github/actions/publish-github-artifact");
  assert.deepEqual(step("publish").with, {
    kind: "pr",
    target: expr("inputs.pr-number"),
    name: "evidence",
    commit: expr("inputs.commit"),
    unassociated: "true",
    "body-file": expr("steps.stage.outputs.body-file"),
    attach: expr("steps.stage.outputs.attach"),
    "github-token": expr("inputs.github-token"),
  });
  assert.ok(!steps.some(({ uses }) => uses?.startsWith("actions/upload-artifact@")));
});

test("a run that handed no recording over is no failure of the download", () => {
  const { name, pattern } = step("download").with;
  assert.equal(name, undefined, "a missing artifact of an exact name is an error");
  assert.equal(pattern, expr("steps.handover.outputs.name"));
});

test("a failing step and a refusal of GitHub only warn", () => {
  for (const id of ["handover", "download", "stage", "scan", "publish"]) {
    assert.equal(step(id)["continue-on-error"], true, id);
  }
  const warn = (publish) =>
    spawnSync("bash", ["-e", "-c", steps.at(-1).run], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, STEPS: JSON.stringify({ publish }) },
    });
  for (const publish of [
    { outcome: "failure", outputs: {} },
    { outcome: "success", outputs: { published: "false" } },
  ]) {
    assert.match(warn(publish).stdout, /::warning::/u);
  }
  for (const publish of [
    { outcome: "success", outputs: { published: "true" } },
    { outcome: "skipped", outputs: {} },
  ]) {
    assert.deepEqual([warn(publish).status, warn(publish).stdout], [0, ""], publish.outcome);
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

const ROOT = path.join(__dirname, "../../..");
const parse = (file) => parseWorkflow(fs.readFileSync(path.join(ROOT, file), "utf8"));
const callOf = (list) => list.find((entry) => entry.uses?.endsWith("/publish-evidence"));

test("each publishing workflow passes the recording and the commit on", () => {
  const calls = [
    callOf(parse(".github/actions/run-ad-hoc-agent-ops/action.yml").runs.steps),
    callOf(parse(".github/actions/publish-work-item/action.yml").runs.steps),
    callOf(parse(".github/actions/publish-unblock-result/action.yml").runs.steps),
  ];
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
  const inputs = Object.keys(parse(".github/actions/publish-evidence/action.yml").inputs);
  for (const call of calls) {
    assert.equal(call["continue-on-error"], true);
    assert.deepEqual(new Set(Object.keys(call.with)), new Set(inputs));
    for (const input of inputs) assert.match(call.with[input], /outputs|inputs/u, input);
  }
  const adHoc = parse(".github/workflows/ad-hoc-agent.yml").jobs["publish-ad-hoc-result"];
  const publish = adHoc.steps.find(({ id }) => id === "publish").with;
  assert.equal(publish.commit, expr("needs.push-ad-hoc-draft.outputs.head-sha"));
  assert.match(publish["structured-output-artifact"], /run-ad-hoc-agent\.outputs/u);
  const options = parse(".github/actions/resolve-workflow-options/action.yml").outputs;
  assert.equal(options.commit.value, expr("steps.resolve.outputs.commit"));
  const work = parse(".github/workflows/implement-work-item.yml").jobs;
  const packed = Object.values(work)
    .flatMap((job) => job.steps ?? [])
    .find((entry) => entry.uses?.endsWith("/publish-work-item")).with["options-json"];
  const [, template, values] = /^\$\{\{ format\('(.+?)', (.+)\) \}\}$/su.exec(packed);
  const commitAt = Number(/"commit":\{(\d+)\}/u.exec(template)[1]);
  const sources = values.split(/, (?=toJSON\()/u);
  assert.equal(commitAt, sources.length - 1);
  assert.match(sources[commitAt], /needs\.push-work\.outputs\.head-sha/u);
});
