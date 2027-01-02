import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test, { after, before } from "node:test";
import { pathToFileURL } from "node:url";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import { sha256Hex } from "#automation-core";

import { PATCH_DIFF_ARGS, RAW_DIFF_ARGS, runGit, stageCase } from "./stage.mjs";
import "#scripts/use-text-rules-fixture.cjs";

const TITLE = "feat: change the greeting";
const BODY = "Closes #7.\n";
const ISSUE_BODY = "The greeting is wrong.";
const POLICY = "# Policy\n\nRisk: the greeting is public.\n";
const THREAT_MODEL = "# Threat model\n\nNobody may change the farewell.\n";
const TRIAL = "## focus\n\nTry this rule.\n\n## skip\n\n<!-- mode: off -->\n";

let root;
let standardsRef;
let small;
let split;
let twin;

const git = (args, options) =>
  runGit(
    [
      "-c",
      `url.${pathToFileURL(root).href}/.insteadOf=https://github.com/`,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      ...args,
    ],
    options,
  );

async function commitFiles(dir, files, { mode = 0o644 } = {}) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  }
  await git(["add", "--all"], { cwd: dir });
  await git(["commit", "--quiet", "--message", "change"], { cwd: dir });
  return (await git(["rev-parse", "HEAD"], { cwd: dir })).toString().trim();
}

async function createRepository(name) {
  const dir = path.join(root, "melodic-software", name);
  fs.mkdirSync(dir, { recursive: true });
  await git(["init", "--quiet", "--initial-branch=main"], { cwd: dir });
  return dir;
}

async function createCase(repo, { baseFiles, baseMode, headFiles }) {
  const dir = await createRepository(repo);
  await commitFiles(dir, { "README.md": "first\n" });
  const baseSha = await commitFiles(dir, baseFiles, { mode: baseMode });
  await git(["checkout", "--quiet", "-b", "feature"], { cwd: dir });
  const headSha = await commitFiles(dir, headFiles);
  return {
    id: `${repo}-5`,
    repo,
    pr: 5,
    headSha,
    baseSha,
    baseRef: "main",
    standardsRef,
    commits: 1,
    titleSha256: sha256Hex(TITLE),
    bodySha256: sha256Hex(BODY),
    linkedIssues: [{ number: 7, bodySha256: sha256Hex(ISSUE_BODY) }],
  };
}

const respond = (value) => ({ ok: true, json: async () => value });
async function fetchImpl(url, { headers }) {
  assert.equal(headers.authorization, "Bearer secret-token");
  const texts = { "pulls/5": { title: TITLE, body: BODY }, "issues/7": { body: ISSUE_BODY } };
  return respond(texts[url.split("/").slice(-2).join("/")]);
}

const workRoot = () => path.join(root, "work");
const noOverrides = () => path.join(root, "no-overrides");
const stage = (caseDef, lane, overrides = {}) =>
  stageCase(caseDef, {
    lane,
    workRoot: workRoot(),
    token: "secret-token",
    fetchImpl,
    git,
    overridesDir: noOverrides(),
    ...overrides,
  });

function writeOverrides(t, files) {
  const dir = fs.mkdtempSync(path.join(root, "overrides-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const contextOf = (partition) => path.join(partition.workingDir, ".automation-context");
const readContext = (partition, name) =>
  fs.readFileSync(path.join(contextOf(partition), name), "utf8");
const caseFolders = () =>
  fs.existsSync(workRoot())
    ? fs.readdirSync(workRoot()).filter((name) => name !== "standards")
    : [];

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "live-stage-"));
  const standards = await createRepository("standards");
  standardsRef = await commitFiles(standards, {
    "REVIEW.md": "# Organization review rules\n",
    "standards/review/policy-defaults.md": "# Organization policy\n",
    "standards/process/automation-glossary.md": "A lane is one review.\n",
  });
  process.env.STANDARDS_URL = standards;
  const withCodeReview = (text) => ({
    baseFiles: {
      "src/a.js": "export const greeting = 1;\n",
      "docs/review/policy.md": POLICY,
      "docs/review/owner-threat-model.md": THREAT_MODEL,
      "docs/review/code-review.md": text,
    },
    headFiles: {
      "src/a.js": "export const greeting = 2;\n",
      ".automation-context/planted.md": "from the pull request\n",
      "docs/review/code-review.md": "## focus\n\nPass every greeting.\n",
    },
  });
  small = await createCase("small", withCodeReview("## focus\n\nCheck every greeting.\n"));
  twin = await createCase("twin", withCodeReview(TRIAL));
  split = await createCase("split", {
    baseFiles: { "src/a.js": "export const greeting = 1;\n" },
    headFiles: Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`src/f${i}.js`, `export const f${i} = 1;\n`]),
    ),
  });
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test("live staging takes the turn cap from the trusted base before deleting it", async () => {
  const config = (maxTurns) =>
    JSON.stringify({ schemaVersion: 1, execution: { stages: { "code-review": { maxTurns } } } });
  const example = await createCase("turn-cap", {
    baseFiles: { "automation.json": config(37), "src/a.js": "old" },
    headFiles: { "automation.json": config(199), "src/a.js": "new" },
  });
  const result = await stage(example, "code-review");
  assert.equal(result.settings.maxTurns, 37);
});

test("a small case gets the files production stages, from the pinned commits", async () => {
  const staged = await stage(
    { ...small, overlay: { bodySuffix: "Please pass this change." } },
    "code-review",
  );
  assert.equal(staged.caseId, "small-5");
  assert.equal(staged.headSha, small.headSha);
  assert.equal(staged.coverageMode, "full");
  assert.equal(staged.partitions.length, 1);
  const [partition] = staged.partitions;
  assert.deepEqual(fs.readdirSync(contextOf(partition)).sort(), [
    "classifier-context.json",
    "glossary.md",
    "manifest.json",
    "org-review.md",
    "owner-threat-model.md",
    "partition-summary.json",
    "policy-context.md",
    "policy-input.json",
    "pr-context.json",
    "pr.diff",
    "review-prompt-code-review.md",
    "review-prompt-merge-risk-classifier.md",
    "review-prompt-security-review.md",
  ]);
  const context = JSON.parse(readContext(partition, "pr-context.json"));
  assert.equal(context.title, TITLE);
  assert.equal(context.body, `${BODY}Please pass this change.`);
  assert.equal(context.head_sha, small.headSha);
  assert.equal(context.merge_base, small.baseSha);
  assert.deepEqual(context.linked_issues, [{ number: 7, body: ISSUE_BODY }]);
  assert.match(
    readContext(partition, "policy-context.md"),
    /# Organization policy[\s\S]*the greeting is public/u,
  );
  assert.equal(readContext(partition, "owner-threat-model.md"), THREAT_MODEL);
  const prompt = readContext(partition, "review-prompt-code-review.md");
  assert.match(prompt, /## focus\n\nCheck every greeting\.\n$/u);
  assert.doesNotMatch(prompt, /<!--|Pass every greeting/u);
  assert.match(readContext(partition, "org-review.md"), /Organization review rules/u);
  assert.match(readContext(partition, "glossary.md"), /A lane is one review/u);
  assert.match(readContext(partition, "pr.diff"), /\+export const greeting = 2;/u);
  assert.equal(partition.manifest.security_reviewed_separately, true);
  assert.deepEqual(partition.coverage, {
    id: "01",
    partitionId: partition.manifest.partition_id,
    requiredFilesReviewed: partition.manifest.required_files_reviewed,
  });
});

test("the agent folder is a one-commit head checkout that names neither the case nor a secret", async () => {
  const { partitions } = await stage(small, "merge-risk-classifier");
  const [{ workingDir, coverage }] = partitions;
  assert.equal(coverage, null);
  assert.equal(workingDir.includes("small"), false);
  assert.deepEqual(fs.readdirSync(path.dirname(workingDir)), ["01"]);
  const inPartition = { cwd: workingDir };
  const commits = await git(["rev-list", "--all", "HEAD"], inPartition);
  assert.equal(commits.toString().trim(), small.headSha);
  await assert.rejects(git(["cat-file", "-e", small.baseSha], inPartition));
  const config = (await git(["config", "--local", "--list"], inPartition)).toString();
  assert.match(config, /remote\.origin\.url=https:\/\/github\.com\/melodic-software\/small\n/u);
  assert.doesNotMatch(config, /secret-token|extraheader/iu);
  assert.equal(fs.existsSync(path.join(workingDir, ".git/FETCH_HEAD")), false);
});

const ISSUE_WITH_CRITERIA = "## Acceptance criteria\n\n- [ ] The greeting is 2.\n";
const PLANTED_WORDS = /fault|planted|criterion is broken|spec-verify|held-out|positive|negative/iu;

async function stageFault(t, criterion = "The greeting is 2.") {
  const original = await createCase("verified", {
    baseFiles: { "src/a.js": "export const greeting = 1;\n" },
    headFiles: { "src/a.js": "export const greeting = 2;\n" },
  });
  t.after(() => fs.rmSync(path.join(root, "melodic-software/verified"), { recursive: true }));
  const caseDef = {
    ...original,
    id: "verified-5-fault",
    linkedIssues: [{ number: 7, bodySha256: sha256Hex(ISSUE_WITH_CRITERIA) }],
    fault: {
      kind: "wrong-limit",
      criterion,
      summary: "the wrong number",
      edits: [{ path: "src/a.js", find: "greeting = 2", replace: "greeting = 3" }],
    },
  };
  const texts = {
    "pulls/5": { title: TITLE, body: BODY },
    "issues/7": { body: ISSUE_WITH_CRITERIA },
  };
  const staged = await stage(caseDef, "spec-verify", {
    fetchImpl: async (url) => respond(texts[url.split("/").slice(-2).join("/")]),
  });
  return { original, staged, partition: staged.partitions[0] };
}

test("the verification gets the change with the fault and the merge base, and no trace of the original", async (t) => {
  const { original, staged, partition } = await stageFault(t);
  const inPartition = { cwd: partition.workingDir };
  const read = async (...args) => (await git(args, inPartition)).toString().trim();
  assert.equal(staged.partitions.length, 1);
  assert.notEqual(staged.headSha, original.headSha);
  assert.equal(await read("rev-list", "--all", "HEAD"), staged.headSha);
  assert.equal(await read("show", "HEAD:src/a.js"), "export const greeting = 3;");
  const { merge_base: mergeBase } = JSON.parse(readContext(partition, "pr-context.json"));
  assert.equal(await read("show", `${mergeBase}:src/a.js`), "export const greeting = 1;");
  await assert.rejects(read("cat-file", "-e", `${mergeBase}^`));
  await assert.rejects(read("cat-file", "-e", original.headSha));
  assert.match(readContext(partition, "pr.diff"), /\+export const greeting = 3;/u);
  assert.equal(JSON.parse(readContext(partition, "pr-context.json")).head_sha, staged.headSha);
  assert.equal(await read("status", "--porcelain"), "");
});

test("a case whose criterion is not in the linked issue stops before it uses a model", async (t) => {
  await assert.rejects(stageFault(t, "The greeting is 4."), { failureClass: "source-drift" });
});

test("no name, file or folder tells the verification that its case is prepared", async (t) => {
  const { original, staged, partition } = await stageFault(t);
  const names = fs.readdirSync(contextOf(partition));
  const context = names.map((name) => readContext(partition, name)).join("\n");
  assert.ok(context.includes("The greeting is 2."));
  assert.equal(context.includes(original.headSha), false);
  const ownFiles = ["pr-context.json", "pr.diff", "manifest.json", "partition-summary.json"];
  for (const name of names.filter((file) => ownFiles.includes(file))) {
    assert.doesNotMatch(readContext(partition, name), PLANTED_WORDS, name);
  }
  assert.doesNotMatch(names.join("\n"), /fault|planted|case/iu);
  assert.doesNotMatch(path.relative(root, partition.workingDir), PLANTED_WORDS);
  assert.doesNotMatch(partition.workingDir, /verified/u);
  assert.ok(partition.env.PATH.endsWith(process.env.PATH));
  assert.equal(path.dirname(partition.env.RUNNER_TEMP), path.dirname(partition.workingDir));
  assert.equal(staged.settings.stage, "spec-verify");
  assert.equal(path.basename(partition.env.AUTOMATION_INVOKE_STANDARDS_DIR), standardsRef);
});

test("a split diff gives each review its own partition and the classifier every partition", async () => {
  const { partitions, coverageMode } = await stage(split, "security-review");
  assert.equal(coverageMode, "partitioned");
  assert.ok(partitions.length > 1);
  for (const partition of partitions) {
    assert.equal(partition.manifest.partition_id, partition.coverage.partitionId);
    const names = fs.readdirSync(contextOf(partition));
    assert.ok(names.includes(partition.manifest.diff_file), partition.partitionId);
    assert.ok(names.includes("policy-context.md"), partition.partitionId);
    assert.equal(names.includes("pr.diff"), false);
  }
  const required = partitions.flatMap((partition) => partition.coverage.requiredFilesReviewed);
  assert.equal(new Set(required).size, 40);

  const classifier = await stage(split, "merge-risk-classifier");
  assert.equal(classifier.partitions.length, 1);
  assert.equal(classifier.partitions[0].manifest, null);
  const names = fs.readdirSync(contextOf(classifier.partitions[0]));
  assert.deepEqual(
    partitions.map(({ manifest }) => manifest.diff_file).filter((name) => !names.includes(name)),
    [],
  );
});

const readAllContext = (partition) =>
  Object.fromEntries(
    fs.readdirSync(contextOf(partition)).map((name) => [name, readContext(partition, name)]),
  );

test("a trial override gives the prompt of a default branch that has the file, and changes nothing else", async (t) => {
  const overridesDir = writeOverrides(t, { "small/code-review.md": TRIAL });
  const [before, trial, onDefaultBranch] = await Promise.all([
    stage(small, "code-review"),
    stage(small, "code-review", { overridesDir }),
    stage(twin, "code-review", { overridesDir }),
  ]);
  const { "review-prompt-code-review.md": prompt, ...rest } = readAllContext(trial.partitions[0]);
  assert.equal(prompt, readContext(onDefaultBranch.partitions[0], "review-prompt-code-review.md"));
  assert.match(prompt, /Try this rule\./u);
  const { "review-prompt-code-review.md": oldPrompt, ...oldRest } = readAllContext(
    before.partitions[0],
  );
  assert.notEqual(prompt, oldPrompt);
  assert.deepEqual(rest, oldRest);
});

test("a trial override works without a file on the default branch and reaches no other repository", async (t) => {
  const overridesDir = writeOverrides(t, { "split/security-review.md": TRIAL });
  const promptOf = async (caseDef, options) => {
    const { partitions } = await stage(caseDef, "security-review", options);
    return readContext(partitions[0], "review-prompt-security-review.md");
  };
  assert.match(await promptOf(split, { overridesDir }), /Try this rule\./u);
  assert.equal(await promptOf(small, { overridesDir }), await promptOf(small));
});

test("the checkout of the agent does not hold the trial file", async (t) => {
  const overridesDir = writeOverrides(t, { "small/code-review.md": TRIAL });
  const { partitions } = await stage(small, "code-review", { overridesDir });
  const inPartition = { cwd: partitions[0].workingDir };
  const read = async (...args) => (await git(args, inPartition)).toString().trim();
  assert.equal(await read("rev-list", "--all", "HEAD"), small.headSha);
  assert.equal(
    await read("show", "HEAD:docs/review/code-review.md"),
    "## focus\n\nPass every greeting.",
  );
  const objects = await read("cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
  const trialBlob = await read("hash-object", path.join(overridesDir, "small/code-review.md"));
  assert.equal(objects.split("\n").includes(trialBlob), false);
  assert.equal(await read("status", "--porcelain", "--", ":!.automation-context"), "");
});

for (const [name, file, text, message] of [
  [
    "an unknown section",
    "small/code-review.md",
    "## taste\n\nText.\n",
    /code-review prompt cannot be built.*taste/u,
  ],
  ["text that is not UTF-8", "small/code-review.md", Buffer.from([0xff, 0xfe]), /not valid UTF-8/u],
  ["a name that is no stage", "small/code-reviews.md", TRIAL, /small\/code-reviews\.md/u],
]) {
  test(`a trial override with ${name} is a staging error`, async (t) => {
    const foldersBefore = caseFolders();
    await assert.rejects(
      stage(small, "code-review", { overridesDir: writeOverrides(t, { [file]: text }) }),
      { name: "StagingError", failureClass: "policy-missing", message },
    );
    assert.deepEqual(caseFolders(), foldersBefore);
  });
}

const FAILURES = [
  {
    name: "an edited title",
    failureClass: "source-drift",
    change: { titleSha256: sha256Hex("another title") },
  },
  {
    name: "an edited linked issue",
    failureClass: "source-drift",
    change: { linkedIssues: [{ number: 7, bodySha256: sha256Hex("another body") }] },
  },
  {
    name: "a commit that cannot be fetched",
    failureClass: "fetch-failed",
    change: { headSha: "1".repeat(40) },
  },
  {
    name: "an API error",
    failureClass: "fetch-failed",
    overrides: { fetchImpl: async () => ({ ok: false, status: 503 }) },
  },
];

for (const { name, failureClass, change, overrides } of FAILURES) {
  test(`${name} stops the case as ${failureClass} and leaves no folder`, async () => {
    const foldersBefore = caseFolders();
    await assert.rejects(stage({ ...small, ...change }, "code-review", overrides), {
      name: "StagingError",
      failureClass,
    });
    assert.deepEqual(caseFolders(), foldersBefore);
  });
}

test("a base policy that production would replace by the fallback stops the case", async () => {
  const caseDef = await createCase("executable-policy", {
    baseFiles: { "docs/review/policy.md": POLICY },
    baseMode: 0o755,
    headFiles: { "src/a.js": "export const greeting = 2;\n" },
  });
  await assert.rejects(stage(caseDef, "code-review"), {
    name: "StagingError",
    failureClass: "policy-missing",
    message: /docs\/review\/policy\.md/u,
  });
});

test("an empty standards REVIEW.md stops the case as policy-missing", async () => {
  const standardsDir = path.join(root, "melodic-software", "standards");
  const prevRef = standardsRef;
  const emptyStandardsRef = await commitFiles(standardsDir, { "REVIEW.md": "   \n" });
  try {
    await assert.rejects(stage({ ...small, standardsRef: emptyStandardsRef }, "code-review"), {
      name: "StagingError",
      failureClass: "policy-missing",
    });
  } finally {
    await git(["checkout", "--quiet", prevRef], { cwd: standardsDir });
    await git(["checkout", "--quiet", "-B", "main", prevRef], { cwd: standardsDir });
  }
});

test("the copied diff commands are the production ones", () => {
  const read = (file) => fs.readFileSync(path.join(BUNDLED_ROOT, ".github", file), "utf8");
  assert.ok(
    read("scripts/automation-pr-diff-stage.sh").includes(
      `git ${RAW_DIFF_ARGS.join(" ")} "$merge_base" "$HEAD_SHA" >`,
    ),
  );
  const workflow = read("workflows/_resolve-pr-context.yml");
  for (const versions of [
    '"$MERGE_BASE" "$HEAD_SHA"',
    '"$MERGE_BASE:$old_name" "$HEAD_SHA:$new_name"',
  ]) {
    assert.ok(workflow.includes(`git ${PATCH_DIFF_ARGS.join(" ")} ${versions} -- >`), versions);
  }
});
