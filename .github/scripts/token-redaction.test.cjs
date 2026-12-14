const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const COPIES = [
  "packages/factory-core/src/shared/token-redaction.ts",
  "packages/automation-core/src/shared/runtime/token-redaction.ts",
];
const SUMMARIES = [
  "packages/factory-core/src/slices/pr-pipeline/finding-summary.ts",
  "packages/automation-core/src/capabilities/pull-request-review/finding-summary.ts",
];
const load = (file) => import(pathToFileURL(path.join(ROOT, file)).href);

/** Built at run time so that no token-shaped text is committed. */
const filler = (length) => "Ab1".repeat(length).slice(0, length);
const TOKENS = [
  ...["ghp", "gho", "ghu", "ghs", "ghr"].map((p) => `${p}_${filler(36)}`),
  ["github", "pat", filler(40)].join("_"),
  ["sk", "ant", filler(40)].join("-"),
  ["sk", "proj", filler(40)].join("-"),
  `AKIA${"A1".repeat(8)}`,
  `AIza${filler(35)}`,
];

test("both engines have the same token redaction file", () => {
  const [factory, automation] = COPIES.map((file) =>
    fs.readFileSync(path.join(ROOT, file), "utf8"),
  );
  assert.equal(automation, factory);
});

test("redactSensitiveTokens replaces every token shape and leaves ordinary text", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  for (const token of TOKENS) {
    assert.equal(redactSensitiveTokens(`a ${token} b`), "a [REDACTED] b");
  }
  const value = filler(24);
  assert.equal(
    redactSensitiveTokens(`Bearer ${value}, bearer ${value}`),
    "Bearer [REDACTED], bearer [REDACTED]",
  );
  assert.equal(
    redactSensitiveTokens(`https://x-access-token:${value}@github.com/a/b`),
    "https://x-access-token:[REDACTED]@github.com/a/b",
  );
  const ordinary =
    "task-runner reads github_path in src/ask-user.ts and checks the bearer token";
  assert.equal(redactSensitiveTokens(ordinary), ordinary);
});

test("each rule holds at its length limit and stays on one line", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  const cases = [
    [`Bearer ${filler(8)}`, "Bearer [REDACTED]"],
    [`Bearer ${filler(7)}`, null],
    [`bearer ${filler(16)}`, "bearer [REDACTED]"],
    [`bearer ${filler(15)}`, null],
    [`ghp_${filler(8)}`, "[REDACTED]"],
    [`ghp_${filler(7)}`, null],
    [`sk-${filler(12)}`, "[REDACTED]"],
    [`sk-${filler(11)}`, null],
    [`Bearer\n${filler(20)}`, null],
    [`Bearer\u00a0${filler(16)}`, "Bearer\u00a0[REDACTED]"],
    [`Bearer\r${filler(16)}`, "Bearer\r[REDACTED]"],
    [`AIza${filler(30)}`, "[REDACTED]"],
    [`AIza${filler(29)}`, null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactSensitiveTokens(input), expected ?? input, input);
  }
});

test("rules match after a JSON escape and inside quoted values", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  const value = filler(24);
  for (const token of [...TOKENS, `Bearer ${value}`]) {
    for (const jsonEscape of ["\n", "\t", "\u0001"]) {
      const json = JSON.stringify({ a: `x${jsonEscape}${token}` });
      const { a } = JSON.parse(redactSensitiveTokens(json));
      assert.equal(a.replace(token, ""), a, json);
      assert.ok(a.endsWith("[REDACTED]"), json);
    }
  }
  for (const quote of ['"', "'"]) {
    const text = `x-access-token:${quote}${value}${quote}`;
    const expected = `x-access-token:${quote}[REDACTED]${quote}`;
    assert.equal(redactSensitiveTokens(text), expected);
    const json = redactSensitiveTokens(JSON.stringify(text));
    assert.equal(JSON.parse(json), expected);
  }
});

test("a prefix at the end of a JSON string keeps the JSON valid", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const prefix = "x-access-token:";
    for (const value of [
      { a: `see ${prefix}`, b: "c" },
      { a: [`see ${prefix}`, "c"] },
      { [prefix]: "c" },
    ]) {
      for (const json of [
        JSON.stringify(value),
        JSON.stringify(value, null, 2),
      ]) {
        assert.deepEqual(JSON.parse(redactSensitiveTokens(json)), value, json);
      }
    }
  }
});

test("published findings are redacted before they are cut", async () => {
  for (const file of SUMMARIES) {
    const { summarizeFindings } = await load(file);
    for (const token of TOKENS) {
      const [plain] = summarizeFindings(
        [],
        [{ path: token, message: token, suggestion: token }],
      );
      assert.deepEqual(
        [plain.path, plain.message, plain.action],
        ["[REDACTED]", "[REDACTED]", "[REDACTED]"],
      );
      const atLimit = (limit) => `${"x ".repeat(limit / 2 - 8)}${token}`;
      const [cut] = summarizeFindings(
        [],
        [
          {
            path: atLimit(256),
            message: atLimit(600),
            suggestion: atLimit(600),
          },
        ],
      );
      for (const text of [cut.path, cut.message, cut.action]) {
        assert.ok(
          !text.includes(token.slice(0, 8)),
          `${file}: ${text.slice(-30)}`,
        );
      }
    }
  }
});

test("unblock prompts redact review context before it is cut", async () => {
  const factory = await load(
    "packages/factory-core/src/slices/unblock/unblock.ts",
  );
  const automation = await load(
    "packages/automation-core/src/capabilities/pull-request-unblocking/index.ts",
  );
  const { parseGitHubPrSnapshot } = await load(
    "packages/automation-core/src/shared/code-hosting/index.ts",
  );
  const snapshot = parseGitHubPrSnapshot({
    number: 1,
    headSha: "112233445566",
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    unresolvedThreads: [],
  });
  for (const token of TOKENS) {
    for (const text of [token, `${"x ".repeat(102)}${token}`]) {
      const prompts = [
        factory.buildUnblockPrompt({
          prNumber: 1,
          headSha: "a".repeat(40),
          round: 1,
          failingChecks: [],
          reviewFindings: [{ severity: "error", path: "a.ts", message: text }],
          unresolvedThreads: [{ authorLogin: "r", path: "a.ts", body: text }],
        }),
        automation.buildUnblockPrompt({
          snapshot,
          targetMode: "fix-checks",
          failingChecks: [],
          unresolvedThreadNotes: [text],
        }).promptText,
      ];
      for (const prompt of prompts) {
        assert.ok(prompt.includes("[REDACTED]"), prompt);
        assert.ok(!prompt.includes(token.slice(0, 8)), prompt);
      }
    }
  }
});

test("adapter output scrubbing applies the shared rules", async () => {
  const { scrubCredentials } = await load(
    "packages/factory-core/src/slices/adapters/adapter-security.mjs",
  );
  for (const token of TOKENS) {
    assert.equal(scrubCredentials(`a ${token} b`), "a [REDACTED] b");
  }
  const value = filler(24);
  assert.equal(scrubCredentials(`Bearer ${value}`), "Bearer [REDACTED]");
  assert.equal(
    scrubCredentials(`https://x-access-token:${value}@github.com/a/b`),
    "https://x-access-token:[REDACTED]@github.com/a/b",
  );
  const line = JSON.stringify({ a: `x-access-token:${value}`, b: "c\\d" });
  assert.deepEqual(JSON.parse(scrubCredentials(line)), {
    a: "x-access-token:[REDACTED]",
    b: "c\\d",
  });
  const pretty = JSON.stringify(
    { a: `see x-access-token:${value}\n` },
    null,
    2,
  );
  assert.deepEqual(JSON.parse(scrubCredentials(pretty)), {
    a: "see x-access-token:[REDACTED]\n",
  });
});

test("the automation job log is redacted with the same rules", async () => {
  const { elideCiLog } = await load(
    "packages/automation-core/src/shared/runtime/log-elision.ts",
  );
  for (const token of TOKENS) {
    const { text } = elideCiLog(`##[error]failed with ${token}`);
    assert.equal(text, "##[error]failed with [REDACTED]");
  }
});
