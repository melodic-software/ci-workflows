import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { apiLimits, classify, isContentWrite } from "./rate-guard.mjs";

const ACTION_DIR = dirname(fileURLToPath(import.meta.url));
const VECTORS = JSON.parse(
  readFileSync(join(ACTION_DIR, "rate-guard.vectors.json"), "utf8"),
);

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "guard-api-budget-"));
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

test("log-api-budget.sh emits api-calls, api-routes, api-budget, and outputs from readings", () =>
  withTempDir((dir) => {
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

    const report = spawnSync("bash", [join(ACTION_DIR, "log-api-budget.sh")], {
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: dir,
        GITHUB_ACTION_PATH: ACTION_DIR,
        GITHUB_OUTPUT: ghOut,
        GITHUB_STEP_SUMMARY: ghSummary,
        TOKENS: "github-token",
        OUTSIDE: "actions/checkout",
      },
      encoding: "utf8",
    });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /::notice title=api-calls::github-token=1/);
    assert.match(
      report.stdout,
      /::notice title=api-uncounted::github-token actions\/checkout/,
    );
    assert.match(
      report.stdout,
      /::notice title=api-routes::github-token pulls=1/,
    );
    assert.match(readFileSync(ghOut, "utf8"), /calls=github-token-calls=1/);
  }));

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
