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

test("the automation job log is redacted with the same rules", async () => {
  const { elideCiLog } = await load(
    "packages/automation-core/src/shared/runtime/log-elision.ts",
  );
  for (const token of TOKENS) {
    const { text } = elideCiLog(`##[error]failed with ${token}`);
    assert.equal(text, "##[error]failed with [REDACTED]");
  }
});
