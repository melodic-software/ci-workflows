import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  apiLimits,
  classify,
  createRateLimitLatch,
  createScriptCalls,
  isContentWrite,
  recordFailure,
} from "./rate-guard.mjs";

const ACTION_DIR = dirname(fileURLToPath(import.meta.url));
const VECTORS = JSON.parse(
  readFileSync(join(ACTION_DIR, "rate-guard.vectors.json"), "utf8"),
);

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "setup-api-budget-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("setup.sh exports script paths to GITHUB_OUTPUT and API_BUDGET_SCRIPT to GITHUB_ENV", () =>
  withTempDir((dir) => {
    const ghOut = join(dir, "output");
    const ghEnv = join(dir, "env");
    writeFileSync(ghOut, "");
    writeFileSync(ghEnv, "");
    const res = spawnSync("bash", [join(ACTION_DIR, "setup.sh")], {
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTION_PATH: ACTION_DIR,
        GITHUB_OUTPUT: ghOut,
        GITHUB_ENV: ghEnv,
      },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const out = readFileSync(ghOut, "utf8");
    const envOut = readFileSync(ghEnv, "utf8");
    assert.match(out, /^script-path=.*api-budget\.bash$/mu);
    assert.match(out, /^rate-guard-path=.*rate-guard\.mjs$/mu);
    assert.match(out, /^rate-limits-path=.*rate-limits\.json$/mu);
    assert.match(envOut, /^API_BUDGET_SCRIPT=.*api-budget\.bash$/mu);
  }));

test("shared report-api-budget.sh emits plain api-calls, api-routes, api-budget, and suppresses zero-call noise", () =>
  withTempDir((dir) => {
    const sharedReport = join(
      ACTION_DIR,
      "..",
      "_shared",
      "report-api-budget.sh",
    );
    const ghOut = join(dir, "output");
    const ghSummary = join(dir, "summary");
    writeFileSync(ghOut, "");
    writeFileSync(ghSummary, "");
    const resp = join(dir, "resp.http");
    writeFileSync(
      resp,
      [
        "HTTP/2 200",
        "x-ratelimit-limit: 5000",
        "x-ratelimit-remaining: 4990",
        "x-ratelimit-used: 10",
        "x-ratelimit-reset: 1800000000",
        "x-ratelimit-resource: core",
        "",
        '{"ok":true}',
      ].join("\r\n"),
    );
    const record = spawnSync(
      "bash",
      [
        "-c",
        `. "$1/api-budget.bash" && api_budget_read github-token "$2" "pulls"`,
        "_",
        ACTION_DIR,
        resp,
      ],
      {
        env: { PATH: process.env.PATH, RUNNER_TEMP: dir },
        encoding: "utf8",
      },
    );
    assert.equal(record.status, 0, record.stderr);
    assert.equal(record.stdout.trim(), '{"ok":true}');

    const report = spawnSync("bash", [sharedReport], {
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: dir,
        GITHUB_ACTION_PATH: ACTION_DIR,
        GITHUB_OUTPUT: ghOut,
        GITHUB_STEP_SUMMARY: ghSummary,
        TOKENS: "github-token lanes-app",
        OUTSIDE: "actions/checkout",
        EMIT_CALLS_OUTPUT: "true",
      },
      encoding: "utf8",
    });
    assert.equal(report.status, 0, report.stderr);
    assert.doesNotMatch(
      report.stdout,
      /::notice title=api-(calls|routes|budget|uncounted)::/u,
    );
    assert.match(
      report.stdout,
      /^api-calls github-token=1 core-by-reset=1800000000:1$/mu,
    );
    assert.doesNotMatch(report.stdout, /lanes-app/u);
    assert.doesNotMatch(
      report.stdout,
      /not-modified=0|graphql=0|rest=0|core-unread=0/u,
    );
    assert.match(
      report.stdout,
      /^api-uncounted github-token actions\/checkout$/mu,
    );
    assert.match(report.stdout, /^api-routes github-token pulls=1$/mu);
    assert.match(
      readFileSync(ghOut, "utf8"),
      /calls=github-token-calls=1 lanes-app-calls=0/,
    );
  }));

test("createScriptCalls suppresses zero-call output and omits zero counters without notice annotations", () => {
  const empty = createScriptCalls();
  assert.equal(empty.line("demo"), "");

  const used = createScriptCalls();
  used.count("github-token", "200 5000 4999 1 1800000000 core pulls\n");
  used.count("github-token", "304 5000 4999 1 1800000000 core pulls\n");
  const line = used.line("demo");
  assert.equal(line, "api-calls script=demo github-token=1 not-modified=1\n");
  assert.doesNotMatch(line, /::notice|lanes-app=0|graphql=0/u);
});

test("rate-guard classify matches all shipped rate-guard.vectors.json cases", () => {
  const now = VECTORS.vector_now * 1000;
  for (const vector of VECTORS.vectors) {
    const got = classify(vector.input, {
      now,
      readFloor: vector.read_floor ?? null,
      stopFloor: vector.stop_floor ?? null,
      floorGraceMs: vector.floor_grace_ms ?? 0,
      secondaryOn429: Boolean(vector.secondary_on_429),
    });
    assert.equal(got.latched, vector.expect.latched, vector.name);
    if (vector.expect.pool !== undefined) {
      assert.equal(got.pool, vector.expect.pool, vector.name);
    }
    if (vector.expect.reset !== undefined) {
      assert.equal(got.reset, vector.expect.reset, vector.name);
    }
  }
});

test("rate-limits.json loads valid defaults and rejects malformed overrides", () =>
  withTempDir((dir) => {
    const defaults = apiLimits({ resolvedPath: "" });
    assert.equal(defaults["github-token"]["read-floor"], 0.1);
    assert.equal(defaults["content-creation"]["per-minute"], 80);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{");
    assert.throws(() => apiLimits({ resolvedPath: "", defaultsPath: bad }));
    assert.equal(
      isContentWrite("https://api.github.com/repos/o/r/issues", "POST"),
      true,
    );
    assert.equal(
      isContentWrite("https://api.github.com/repos/o/r/issues", "GET"),
      false,
    );
  }));

function emitFrom(dir, format) {
  const res = spawnSync(
    "bash",
    [
      "-c",
      `. "$1"
      api_budget_emit_calls github-token unused-app
      api_budget_emit_routes github-token unused-app
      api_budget_emit github-token unused-app
      api_budget_emit_content`,
      "emit",
      join(ACTION_DIR, "api-budget.bash"),
    ],
    {
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: dir,
        GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/heads/main",
        GITHUB_JOB: "lint",
        GITHUB_RUN_ID: "7",
        GITHUB_RUN_ATTEMPT: "1",
        ...(format ? { API_BUDGET_FORMAT: format } : {}),
      },
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trimEnd().split("\n");
}

function recordOneCall(dir) {
  mkdirSync(join(dir, "api-budget"));
  writeFileSync(
    join(dir, "api-budget", "github-token"),
    "200 5000 4990 10 1800000000 core user\n",
  );
  writeFileSync(join(dir, "api-budget", "content-creation"), "1000\n1010\n");
}

const CONTEXT = "workflow=.github/workflows/ci.yml job=lint run=7 attempt=1";
const READING =
  "limit=5000 remaining=4990 used=10 reset=1800000000 resource=core cost=na";

test("the library writes plain lines without zeros by default", () =>
  withTempDir((dir) => {
    recordOneCall(dir);
    const plain = [
      "api-calls github-token=1 core-by-reset=1800000000:1",
      "api-routes github-token user=1",
      `api-budget: token=github-token ${CONTEXT} ${READING}`,
      `api-budget: content-creation ${CONTEXT} count=2 max-per-minute=2`,
    ];
    assert.deepEqual(emitFrom(dir), plain);
    assert.deepEqual(emitFrom(dir, "plain"), plain);
  }));

test("API_BUDGET_FORMAT=notice writes annotations with every field, unused tokens included", () =>
  withTempDir((dir) => {
    recordOneCall(dir);
    assert.deepEqual(emitFrom(dir, "notice"), [
      "::notice title=api-calls::github-token=1 not-modified=0 graphql=0 core-by-reset=1800000000:1 core-unread=0",
      "::notice title=api-calls::unused-app=0 not-modified=0 graphql=0",
      "::notice title=api-routes::github-token user=1 rest=0",
      "::notice title=api-routes::unused-app rest=0",
      `::notice title=api-budget::token=github-token ${CONTEXT} ${READING}`,
      `::notice title=api-budget::content-creation ${CONTEXT} count=2 max-per-minute=2`,
    ]);
  }));

test("report mode reads the library's plain lines whatever format the job sets", () => {
  const action = readFileSync(join(ACTION_DIR, "action.yml"), "utf8");
  const reportStep = action.slice(action.indexOf("id: report"));
  assert.match(reportStep, /^ {8}API_BUDGET_FORMAT: plain$/mu);
});

const NOW_MS = 1_700_000_000_000;
const RESET = NOW_MS / 1000 + 600;
const API_URL = "https://api.github.com/repos/acme/demo";

function latchIn(dir, lines) {
  return createRateLimitLatch({
    now: () => NOW_MS,
    log: (line) => lines.push(line),
    fail: () => lines.push("failed"),
    limits: () => apiLimits({ defaultsPath: null }),
    stopFile: join(dir, "stop"),
    hold: false,
    budgetMs: 0,
  });
}

const quotaResponse = (status, remaining) =>
  new Response("{}", {
    status,
    headers: {
      "x-ratelimit-limit": "1000",
      "x-ratelimit-remaining": String(remaining),
      "x-ratelimit-reset": String(RESET),
      "x-ratelimit-resource": "core",
    },
  });

test("the latch warns once under the read floor and names the quota left", async () => {
  const lines = [];
  const latch = createRateLimitLatch({
    now: () => NOW_MS,
    log: (line) => lines.push(line),
    limits: () => ({ "github-token": { "read-floor": 0.5 } }),
    stopFile: null,
  });
  await latch.observe(API_URL, quotaResponse(200, 400), { token: "" });
  await latch.observe(API_URL, quotaResponse(200, 399), { token: "" });
  assert.deepEqual(lines, [
    "::warning::GitHub's core API has under its read floor left (400 of 1000); reads continue",
  ]);
});

test("the latch stops at the stop floor and names the quota left", async () => {
  const lines = [];
  const latch = createRateLimitLatch({
    now: () => NOW_MS,
    log: (line) => lines.push(line),
    fail: () => lines.push("failed"),
    limits: () => ({ "github-token": { "stop-floor": 0.1 } }),
    stopFile: null,
    hold: false,
    budgetMs: 0,
  });
  await latch.observe(API_URL, quotaResponse(200, 50), { token: "" });
  assert.deepEqual(lines, [
    `::error::GET ${API_URL} left GitHub's core API 50 of 1000 requests, at or under its stop-floor share 0.1 (status 200): no call to it before 2023-11-14T22:23:20Z (x-ratelimit-reset); this step fails`,
    "failed",
  ]);
  assert.equal(latch.until(API_URL), RESET);
});

test("the latch reads only complete lines of the job's stop, cause and fallback files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "setup-api-budget-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "stop"), `core ${RESET}\ncore ${RESET + 9}`);
  writeFileSync(
    join(dir, "cause"),
    `core ${RESET} server-503\ncore ${RESET} limit`,
  );
  writeFileSync(join(dir, "fallback"), `core ${RESET}`);
  const latch = latchIn(dir, []);
  assert.equal(latch.until(API_URL), RESET);
  assert.equal(latch.serverStatus(API_URL), 503);
  assert.throws(
    () => latch.check(API_URL),
    (error) => !error.message.includes("fallback"),
  );
  writeFileSync(join(dir, "stop"), `core ${RESET + 9}\ncore ${RESET + 3}\n`);
  writeFileSync(join(dir, "fallback"), `core ${RESET + 9}\n`);
  latch.reload();
  assert.equal(latch.until(API_URL), RESET + 9);
  assert.throws(() => latch.check(API_URL), /\(fallback: /u);
});

test("the latch starts clear when the state files are missing, and an unreadable cause file is ignored", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "setup-api-budget-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "cause"));
  const lines = [];
  assert.equal(latchIn(dir, lines).until(API_URL), null);
  assert.deepEqual(lines, []);
});

test("recordFailure writes the method in upper case", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "setup-api-budget-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  recordFailure({ method: "post", url: API_URL, status: 500, dir });
  recordFailure({ url: API_URL, status: 502, dir });
  assert.equal(
    readFileSync(join(dir, "lane-run-report", "api-failures.jsonl"), "utf8"),
    '{"method":"POST","path":"/repos/acme/demo","status":500}\n{"method":"GET","path":"/repos/acme/demo","status":502}\n',
  );
});
