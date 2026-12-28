"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  AUTOMATION_CONFIG_PATH,
  SOURCE_CONTROL_PATH,
  hasAutomationStandardsRepository,
  readBasePolicy,
  standardsNamed,
} = require("./gate.cjs");
const { runQueue } = require("./queue.cjs");

const NAMES_STANDARDS_YAML = "standards_repository: melodic-software/standards\n";
const NAMES_STANDARDS_JSON = JSON.stringify({
  schemaVersion: 1,
  conventions: { standardsRepository: "melodic-software/standards" },
});
const OTHER_STANDARDS_JSON = JSON.stringify({
  schemaVersion: 1,
  conventions: { standardsRepository: "other/standards" },
});
const EMPTY_AUTOMATION_JSON = JSON.stringify({ schemaVersion: 1 });
const BASE = "b".repeat(40);

test("hasAutomationStandardsRepository detects conventions.standardsRepository, also with a refused value", () => {
  assert.equal(hasAutomationStandardsRepository(NAMES_STANDARDS_JSON), true);
  assert.equal(hasAutomationStandardsRepository(OTHER_STANDARDS_JSON), true);
  assert.equal(hasAutomationStandardsRepository(EMPTY_AUTOMATION_JSON), false);
  for (const standardsRepository of [false, "", " melodic-software/standards "]) {
    const text = JSON.stringify({ conventions: { standardsRepository } });
    assert.equal(hasAutomationStandardsRepository(text), true, text);
    assert.match(standardsNamed(text).failure, /names .*, not melodic-software\/standards/u);
  }
  assert.equal(hasAutomationStandardsRepository("{broken"), false);
  assert.equal(hasAutomationStandardsRepository(""), false);
});

test("standardsNamed accepts JSON and YAML naming melodic-software/standards and rejects others", () => {
  assert.deepEqual(standardsNamed(NAMES_STANDARDS_JSON), {});
  assert.deepEqual(
    standardsNamed(
      JSON.stringify({
        schemaVersion: 1,
        conventions: { standardsRepository: "Melodic-Software/Standards" },
      }),
    ),
    {},
  );
  assert.equal(
    standardsNamed(OTHER_STANDARDS_JSON).failure,
    "automation.json#conventions.standardsRepository / docs/conventions/source-control.yaml names other/standards, not melodic-software/standards, so no dependabot policy is read",
  );
  assert.equal(
    standardsNamed(EMPTY_AUTOMATION_JSON).failure,
    "automation.json#conventions.standardsRepository / docs/conventions/source-control.yaml names no standards_repository, not melodic-software/standards, so no dependabot policy is read",
  );
});

test("readBasePolicy reads automation.json first, overrides legacy YAML when set, and falls back when absent", async () => {
  const makeGithub = (files, errors = {}) => {
    const reads = [];
    return {
      reads,
      github: {
        rest: {
          repos: {
            getContent: async (params) => {
              reads.push(params.path);
              if (errors[params.path]) throw errors[params.path];
              const data = files[params.path];
              if (data === undefined || data === null) {
                throw Object.assign(new Error("Not Found"), { status: 404 });
              }
              return { data };
            },
          },
        },
      },
    };
  };
  const context = { repo: { owner: "melodic-software", repo: "example" } };
  const pr = { base: { sha: BASE } };

  const fromAutomation = makeGithub({
    [AUTOMATION_CONFIG_PATH]: NAMES_STANDARDS_JSON,
  });
  const okAutomation = await readBasePolicy({
    github: fromAutomation.github,
    context,
    pr,
    env: {},
    readStandards: () => ({ text: "{}" }),
  });
  assert.deepEqual(okAutomation, { text: "{}" });
  assert.deepEqual(fromAutomation.reads, [AUTOMATION_CONFIG_PATH]);

  const overridden = makeGithub({
    [AUTOMATION_CONFIG_PATH]: OTHER_STANDARDS_JSON,
    [SOURCE_CONTROL_PATH]: NAMES_STANDARDS_YAML,
  });
  const failOverride = await readBasePolicy({
    github: overridden.github,
    context,
    pr,
    env: {},
    readStandards: () => {
      throw new Error("should not read standards");
    },
  });
  assert.deepEqual(overridden.reads, [AUTOMATION_CONFIG_PATH]);
  assert.match(
    failOverride.failure,
    /automation\.json#conventions\.standardsRepository \/ docs\/conventions\/source-control\.yaml names other\/standards/u,
  );

  const fallback = makeGithub({
    [AUTOMATION_CONFIG_PATH]: EMPTY_AUTOMATION_JSON,
    [SOURCE_CONTROL_PATH]: NAMES_STANDARDS_YAML,
  });
  const okFallback = await readBasePolicy({
    github: fallback.github,
    context,
    pr,
    env: {},
    readStandards: () => ({ text: "{}" }),
  });
  assert.deepEqual(okFallback, { text: "{}" });
  assert.deepEqual(fallback.reads, [AUTOMATION_CONFIG_PATH, SOURCE_CONTROL_PATH]);

  const brokenRead = makeGithub(
    {},
    {
      [AUTOMATION_CONFIG_PATH]: Object.assign(new Error("Bad Gateway"), {
        status: 502,
      }),
    },
  );
  const failRead = await readBasePolicy({
    github: brokenRead.github,
    context,
    pr,
    env: {},
    readStandards: () => ({ text: "{}" }),
  });
  assert.match(failRead.failure, /automation\.json could not be read at the base: Bad Gateway/u);
});

test("a base policy request rejected without an error still refuses the pull request", async () => {
  const github = { rest: { repos: { getContent: () => Promise.reject(null) } } };
  const policy = await readBasePolicy({
    github,
    context: { repo: { owner: "example", repo: "demo" } },
    pr: { base: { sha: BASE } },
    readStandards: assert.fail,
  });
  assert.equal(policy.failure, "automation.json could not be read at the base: unknown error");
});

test("queue.cjs reads automation.json conventions.standardsRepository first and falls back to source-control.yaml", async () => {
  const runCase = async (files, { automationDir = false } = {}) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "queue-dual-read-"));
    try {
      if (automationDir) {
        fs.mkdirSync(path.join(workspace, AUTOMATION_CONFIG_PATH), {
          recursive: true,
        });
      }
      for (const [rel, text] of Object.entries(files)) {
        const target = path.join(workspace, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text, "utf8");
      }
      const notices = [];
      let standardsCalls = 0;
      const github = {
        rest: { pulls: { list: Symbol("list") } },
        paginate: async () => [
          {
            number: 7,
            node_id: "PR_7",
            user: { id: 49699333 },
            title: "build: bump dep",
            body: "",
            head: { sha: "a".repeat(40), ref: "dependabot/npm/a" },
            auto_merge: null,
          },
        ],
      };
      const counts = await runQueue({
        github,
        app: github,
        context: { repo: { owner: "melodic-software", repo: "example" } },
        core: {
          info: () => {},
          notice: (m) => notices.push(m),
          warning: () => {},
          setFailed: () => {},
        },
        env: { GITHUB_WORKSPACE: workspace },
        readStandards: () => {
          standardsCalls += 1;
          return { failure: "sentinel-standards-reached" };
        },
      });
      return { counts, notices, standardsCalls };
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  };

  const fromAutomation = await runCase({
    [AUTOMATION_CONFIG_PATH]: NAMES_STANDARDS_JSON,
  });
  assert.equal(fromAutomation.standardsCalls, 1);
  assert.match(fromAutomation.notices[0], /sentinel-standards-reached/u);

  const overridden = await runCase({
    [AUTOMATION_CONFIG_PATH]: OTHER_STANDARDS_JSON,
    [SOURCE_CONTROL_PATH]: NAMES_STANDARDS_YAML,
  });
  assert.equal(overridden.standardsCalls, 0);
  assert.match(
    overridden.notices[0],
    /automation\.json#conventions\.standardsRepository \/ docs\/conventions\/source-control\.yaml names other\/standards/u,
  );

  const fallback = await runCase({
    [AUTOMATION_CONFIG_PATH]: EMPTY_AUTOMATION_JSON,
    [SOURCE_CONTROL_PATH]: NAMES_STANDARDS_YAML,
  });
  assert.equal(fallback.standardsCalls, 1);

  const unreadable = await runCase({}, { automationDir: true });
  assert.equal(unreadable.standardsCalls, 0);
  assert.match(unreadable.notices[0], /automation\.json could not be read: EISDIR/u);
});
