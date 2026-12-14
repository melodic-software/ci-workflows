const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const load = (file) => import(pathToFileURL(path.join(ROOT, file)).href);

/** Built at run time so that no token-shaped text is committed. */
const BODY = "Ab1".repeat(12);
const TOKEN = `ghp_${BODY}`;
const SPLIT = `g\u200Bhp_${BODY}`;
const leaks = (text) => text.includes(BODY);
/** Counts `[REDACTED]`, also after markdown escaping. */
const redactions = (text) =>
  (text.match(/(?:\[|&#91;)REDACTED(?:\]|&#93;)/gu) ?? []).length;

test("automation sanitizers strip invisible characters before redacting", async () => {
  const { sanitizeInlineText, sanitizeMultilineText } = await load(
    "packages/automation-core/src/shared/presentation/sanitizer.ts",
  );
  const dashed = `sk\u2014ant\u2014${BODY}`;
  for (const text of [TOKEN, SPLIT, dashed]) {
    assert.equal(sanitizeInlineText(`a ${text}`), "a [REDACTED]");
    assert.equal(sanitizeMultilineText(`a\n${text}`), "a\n[REDACTED]");
  }
});

test("the factory unblock prompt redacts every field and notes a cut", async () => {
  const { buildUnblockPrompt } = await load(
    "packages/factory-core/src/slices/unblock/unblock.ts",
  );
  const base = { prNumber: 1, headSha: "a".repeat(40), round: 1 };
  for (const text of [TOKEN, SPLIT]) {
    const prompt = buildUnblockPrompt({
      ...base,
      headRef: text,
      baseRef: text,
      failingChecks: [{ name: text, conclusion: text }],
      reviewFindings: [{ severity: text, path: text, message: "m" }],
      unresolvedThreads: [{ authorLogin: text, path: text, id: text }],
    });
    assert.ok(!leaks(prompt), prompt);
    assert.equal(redactions(prompt), 9, prompt);
  }

  const long = "x".repeat(400);
  const cut = buildUnblockPrompt({
    ...base,
    failingChecks: [],
    reviewFindings: Array.from({ length: 8 }, () => ({ message: long })),
    unresolvedThreads: Array.from({ length: 8 }, () => ({ body: long })),
  });
  assert.ok(Buffer.byteLength(cut) <= 2800);
  assert.ok(
    cut.endsWith("(cut: context.json has every check, finding and thread)\n"),
  );
});

test("the automation unblock prompt keeps threads ahead of logs and redacts every field", async () => {
  const { buildUnblockPrompt } = await load(
    "packages/automation-core/src/capabilities/pull-request-unblocking/index.ts",
  );
  const { parseGitHubPrSnapshot } = await load(
    "packages/automation-core/src/shared/code-hosting/index.ts",
  );
  const snapshot = parseGitHubPrSnapshot({
    number: 1,
    headSha: "112233445566",
    baseRef: TOKEN,
    state: "OPEN",
    isDraft: false,
    unresolvedThreads: [],
  });
  const prompt = buildUnblockPrompt({
    snapshot,
    targetMode: "fix-checks",
    failingChecks: [
      { name: SPLIT, elidedLog: `${SPLIT}\n${"log line\n".repeat(5000)}` },
    ],
    unresolvedThreadNotes: ["the thread note"],
    extraContext: SPLIT,
  });
  assert.equal(prompt.truncated, true);
  assert.ok(prompt.bytes <= 24_576);
  assert.ok(prompt.promptText.includes("the thread note"));
  assert.ok(
    prompt.promptText.endsWith("(cut: context.json has the full context)"),
  );
  assert.ok(!leaks(prompt.promptText));

  const uncut = buildUnblockPrompt({
    snapshot,
    targetMode: "fix-checks",
    failingChecks: [{ name: SPLIT, elidedLog: SPLIT }],
    unresolvedThreadNotes: [SPLIT],
    extraContext: SPLIT,
  });
  assert.equal(uncut.truncated, false);
  assert.ok(!leaks(uncut.promptText), uncut.promptText);
  assert.equal(redactions(uncut.promptText), 5, uncut.promptText);
});

test("automation credential scrubbing applies the shared rules", async () => {
  const { scrubCredentials, scrubValueCredentials } = await load(
    "packages/automation-core/src/shared/agent-execution/security.ts",
  );
  assert.equal(scrubCredentials(`a ${TOKEN}`, undefined), "a [REDACTED]");
  assert.deepEqual(scrubValueCredentials({ a: [`b ${TOKEN}`] }, undefined), {
    a: ["b [REDACTED]"],
  });
});

test("the factory verdict comment redacts reasons and paths", async () => {
  const { renderPrVerdictComment } = await load(
    "packages/factory-core/src/slices/observability/index.mjs",
  );
  const body = renderPrVerdictComment({
    outcome: "fail",
    headSha: "c".repeat(40),
    codeVerdict: "changes-requested",
    codeFindingsCount: 1,
    securityVerdict: "pass",
    securityFindingsCount: 0,
    failureReasons: [TOKEN, SPLIT],
    holdReasons: [TOKEN, SPLIT],
    findings: [{ path: SPLIT, message: "m" }],
  });
  assert.ok(!leaks(body), body);
  assert.equal(redactions(body), 5, body);
});
