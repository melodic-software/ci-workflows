const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const load = (file) => import(pathToFileURL(path.join(ROOT, file)).href);
const loadShared = (file) => load(`packages/automation-core/src/${file}`);
const loadRules = () => loadShared("shared/runtime/token-redaction.ts");

const filler = (length) => "Ab1".repeat(length).slice(0, length);
const JWT = [`eyJ${filler(20)}`, filler(30), filler(20)].join(".");
const TAIL = "ZZtail".repeat(6);

test("a match covers its invisible characters and leaves the others", async () => {
  const { redactSensitiveTokens } = await loadRules();
  const plain = "a\u200bb \u2014 c\0d \u{e0041}e\ufe0f";
  assert.equal(redactSensitiveTokens(plain), plain);
  const weak = "Bearer\nauthentication and sk-learning";
  assert.equal(redactSensitiveTokens(`${weak} ghp_${TAIL}`), `${weak} [REDACTED]`);
  for (const mark of ["\u200b", "\ufe0f", "\ufeff", "\u{e0041}", "\0"]) {
    for (const token of [
      `ghp_ZZ${mark}${TAIL}`,
      `g${mark}hp_${TAIL}`,
      `sk\u2014ZZ${mark}${TAIL}`,
    ]) {
      assert.equal(
        redactSensitiveTokens(`${plain}${mark} ${token}${mark} ${plain}`),
        `${plain}${mark} [REDACTED]${mark} ${plain}`,
      );
    }
    assert.equal(redactSensitiveTokens(`a${mark}ghp_${TAIL}`), `a${mark}[REDACTED]`);
    assert.equal(
      redactSensitiveTokens(`Bearer${mark} ${TAIL}${mark}, b`),
      `Bearer${mark} [REDACTED]${mark}, b`,
    );
  }
});

const COOKIE = `xoxd-${filler(24)}=`;
const JOINED_TO_COOKIE = [
  `${COOKIE}Bearer\ufe0f ${TAIL}`,
  `${COOKIE}ghp_ZZtail\u200b${TAIL}`,
  `${COOKIE}sk-ZZtail\u2014${TAIL}`,
  `${COOKIE}xoxb-ZZtail\0${TAIL}`,
  `${COOKIE}ghp_ZZtail\u{e0041}${TAIL}`,
  `${JWT}Bearer\u200b~${TAIL}`,
  `${COOKIE}bearer\u0085ZZtailZZtail`,
  `ghs_${filler(36)}\u2014x-access-token:\u200b${TAIL}`,
  `${COOKIE}\u2014ya29.ZZtail\0${TAIL}`,
  `ghp_${filler(36)}\u200bya29.ZZtail\u200b${TAIL}`,
  `ghp_${filler(36)}\ufeff_<!-- x -->ya29.ZZtail\u200b${TAIL}`,
  `ghp_${filler(36)}\u200beyJ${filler(20)}.ZZtail\u200b${TAIL}.${TAIL}`,
  `ghp_${filler(36)}\u2060b9<!-- x -->eyJ${filler(6)}\u2060ZZtail.${TAIL}.${TAIL}`,
  `ghp_${filler(36)}\u2060b9<!-- x -->sk-ZZtail\u2060${TAIL}`,
  `hooks.slack.com/services/${filler(24)}\u200bab/eyJ${filler(20)}.ZZtail\u200b${TAIL}.${TAIL}`,
];
const SPLIT_ESCAPE = `${COOKIE}ghp_ZZtail\\u\u200b200b${TAIL}`;

test("listed joined tokens stay redacted in title, inline, multiline, comment and verdict text", async () => {
  const { redactSensitiveTokens } = await loadRules();
  const { summarizeFindings } = await loadShared(
    "capabilities/pull-request-review/finding-summary.ts",
  );
  const { elideCiLog } = await loadShared("shared/runtime/log-elision.ts");
  const presentation = await loadShared("shared/presentation/index.ts");
  const { renderActionRequiredComment } = await loadShared(
    "capabilities/work-triage/action-required.ts",
  );
  const { inlineText } = await load(
    ".github/actions/run-automation-core/commands/pr-verdict-report.ts",
  );
  const sanitizers = [
    presentation.sanitizePlainTitle,
    presentation.sanitizeInlineText,
    presentation.sanitizeMultilineText,
    presentation.escapePlainText,
    presentation.sanitizeBoundedWorkItemComment,
    inlineText,
    (text) =>
      renderActionRequiredComment({
        login: "person",
        items: [{ kind: "decision", text, recommended: text }],
        rules: { heading: "Action required", labels: { decision: "Decision" } },
      }),
  ];
  for (const text of [...JOINED_TO_COOKIE, SPLIT_ESCAPE]) {
    for (const first of [
      redactSensitiveTokens(text),
      summarizeFindings([], [{ path: "a", message: text }])[0].message,
      elideCiLog(text).text,
    ]) {
      for (const sanitize of sanitizers) {
        assert.doesNotMatch(sanitize(first), /Ztail/u, JSON.stringify(text));
      }
    }
  }
});

test("a label at the end of a match stays readable for the next line", async () => {
  const { elideCiLog } = await loadShared("shared/runtime/log-elision.ts");
  const { sanitizeInlineText, sanitizeMultilineText } = await loadShared(
    "shared/presentation/index.ts",
  );
  for (const [line, expected] of [
    [`ghs_${filler(36)}.x-access-token:`, "[REDACTED]x-access-token:"],
    [`${COOKIE}x-access-token:`, "[REDACTED]x-access-token:"],
    [`Bearer ${filler(36)}\\/x-access-token:`, "Bearer [REDACTED]x-access-token:"],
  ]) {
    const { text } = elideCiLog(`${line}\n${TAIL}`);
    assert.equal(sanitizeMultilineText(text), `${expected}\n[REDACTED]`);
  }
  for (const lead of [`ghs_${filler(36)}.`, COOKIE]) {
    const { text } = elideCiLog(`${lead}Bearer\n${TAIL}`);
    assert.equal(sanitizeInlineText(text), "[REDACTED]Bearer [REDACTED]");
    assert.equal(
      elideCiLog(`${lead}Bearer<!--ghp_${TAIL}--> b`).text,
      "[REDACTED]Bearer<!--[REDACTED]--> b",
    );
  }
});

test("joined tokens stay redacted after scrubbed JSON is parsed", async () => {
  const { scrubCredentials } = await loadShared("shared/agent-execution/security.ts");
  const { sanitizePlainTitle } = await loadShared("shared/presentation/index.ts");
  const escaped = (value) =>
    JSON.stringify(value).replaceAll(/[^ -~]/gu, (mark) =>
      mark
        .split("")
        .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .join(""),
    );
  for (const text of JOINED_TO_COOKIE) {
    for (const value of [text, `${text}\u2060`, `${text}\udb40`]) {
      const once = JSON.parse(scrubCredentials(escaped({ a: value }), []));
      assert.doesNotMatch(sanitizePlainTitle(once.a), /Ztail/u);
      const nested = escaped({ b: escaped({ a: value }) });
      const twice = JSON.parse(JSON.parse(scrubCredentials(nested, [])).b);
      assert.doesNotMatch(sanitizePlainTitle(twice.a), /Ztail/u);
    }
  }
});

test("joined tokens stay redacted after an HTML comment is removed", async () => {
  const { redactSensitiveTokens } = await loadRules();
  const { sanitizeMultilineText, visibleText } = await loadShared("shared/presentation/index.ts");
  for (const comment of ["<!-- x -->", '<!-- "x" -->']) {
    const scrubbed = redactSensitiveTokens(`${COOKIE}ghp_ZZtail${comment}${TAIL} b`);
    assert.equal(sanitizeMultilineText(visibleText(scrubbed)), "[REDACTED][REDACTED] b");
  }
});

test("joined tokens stay redacted in harness problems", async () => {
  const { redactSensitiveTokens } = await loadRules();
  const { sanitizeHarnessProblemLine } = await load(
    ".github/actions/run-automation-core/commands/harness-problems.ts",
  );
  const { sanitizeHarnessProblems, sanitizeTelemetryHarnessProblems } = await loadShared(
    "shared/telemetry/harness-problems.ts",
  );
  const softHyphen = `${COOKIE}ghp_ZZtail\u00ad${TAIL}`;
  for (const text of [...JOINED_TO_COOKIE, softHyphen]) {
    const scrubbed = redactSensitiveTokens(text);
    assert.doesNotMatch(sanitizeHarnessProblemLine(scrubbed), /Ztail/u);
    assert.doesNotMatch(sanitizeHarnessProblems([scrubbed]).join(), /Ztail/u);
    assert.doesNotMatch((sanitizeTelemetryHarnessProblems([scrubbed]) ?? []).join(), /Ztail/u);
  }
});
