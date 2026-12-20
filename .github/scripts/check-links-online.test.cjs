"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const { readOptInProperty } = require(
  path.join(
    __dirname,
    "..",
    "actions",
    "check-opt-in-property",
    "read-property.cjs",
  ),
);
const reportActionDir = path.join(
  __dirname,
  "..",
  "actions",
  "report-online-links",
);
const reportScript = path.join(reportActionDir, "write-report.sh");
const resolveConfigScript = path.join(
  __dirname,
  "..",
  "actions",
  "resolve-lychee-config",
  "resolve.ts",
);
const collectDeadLinksScript = path.join(
  __dirname,
  "..",
  "actions",
  "collect-dead-links",
  "collect.ts",
);

const source = fs.readFileSync(
  path.join(__dirname, "..", "workflows", "check-links-online.yml"),
  "utf8",
);
const workflow = parseWorkflow(source);
const job = workflow.jobs["check-links"];
const [
  gate,
  checkout,
  config,
  standards,
  installLychee,
  lychee,
  report,
  dead,
  upload,
] = job.steps;

async function runGate({
  eventName,
  properties,
  optInProperty = "link-check-online",
}) {
  const outputs = {};
  const failed = [];
  const requests = [];
  const github = {
    request: async (route, params) => {
      requests.push({ route, params });
      if (properties instanceof Error) throw properties;
      return { data: properties };
    },
  };
  const core = {
    info: () => {},
    notice: () => {},
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    setFailed: (message) => failed.push(message),
  };
  const context = { eventName, repo: { owner: "o", repo: "r" } };
  await readOptInProperty({
    github,
    context,
    core,
    env: { OPT_IN_PROPERTY: optInProperty },
  });
  return { outputs, failed, requests };
}

test("the workflow is reusable only, read-only, and declares no secrets", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
  assert.equal(workflow.on.workflow_call.secrets, undefined);
  assert.equal(workflow.on.workflow_call.inputs.runner.required, true);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.doesNotMatch(source, /\$\{\{\s*secrets\./u);
});

function runLycheeStep({
  standardsPath = "",
  callerConfig = "",
  extraArgs = "",
  globs = "'**/*.md'",
  requestedVersion = "",
  installedVersion = "0.24.2",
  exitCode = 0,
  token = "test-token",
} = {}) {
  const directory = makeTemporaryDirectory("check-links-online-lychee-");
  const binDir = path.join(directory, "bin");
  const reportPath = path.join(directory, "nested", "report.json");
  const outputPath = path.join(directory, "github-output.txt");
  const capturePath = path.join(directory, "argv.json");
  const tokenPath = path.join(directory, "token.txt");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(outputPath, "");
  const fakeLychee = path.join(binDir, "lychee");
  fs.writeFileSync(
    fakeLychee,
    `#!/usr/bin/env bash
printf '%s' "\${GITHUB_TOKEN:-}" >"$CAPTURE_TOKEN"
node -e 'require("node:fs").writeFileSync(process.env.CAPTURE_ARGV, JSON.stringify(process.argv.slice(1)))' -- "$@"
exit "$FAKE_EXIT"
`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["-c", lychee.run], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      GITHUB_TOKEN: token,
      GITHUB_OUTPUT: outputPath,
      REPORT: reportPath,
      STANDARDS_PATH: standardsPath,
      CALLER_CONFIG: callerConfig,
      EXTRA_ARGS: extraArgs,
      GLOBS: globs,
      REQUESTED_VERSION: requestedVersion,
      INSTALLED_VERSION: installedVersion,
      CAPTURE_ARGV: capturePath,
      CAPTURE_TOKEN: tokenPath,
      FAKE_EXIT: String(exitCode),
    },
  });
  return {
    directory,
    reportPath,
    status: result.status,
    log: `${result.stdout}${result.stderr}`,
    output: fs.readFileSync(outputPath, "utf8"),
    argv: fs.existsSync(capturePath)
      ? JSON.parse(fs.readFileSync(capturePath, "utf8"))
      : undefined,
    token: fs.existsSync(tokenPath)
      ? fs.readFileSync(tokenPath, "utf8")
      : undefined,
  };
}

test("lychee installs via shared install-lychee and hands a verbose JSON report to the report step", () => {
  assert.doesNotMatch(source, /lycheeverse\/lychee-action/u);
  assert.equal(installLychee.uses, "$/.github/actions/install-lychee");
  assert.equal(installLychee.id, "install-lychee");
  assert.equal(lychee.id, "lychee");
  assert.equal(lychee.name, "Check links (online)");
  assert.equal(lychee.uses, undefined);
  assert.equal(lychee.shell, "bash");
  assert.equal(lychee.env.GITHUB_TOKEN, `\${{ github.token }}`);
  assert.equal(lychee.env.REPORT, `\${{ runner.temp }}/lychee/report.json`);
  assert.equal(
    lychee.env.INSTALLED_VERSION,
    `\${{ steps.install-lychee.outputs.version }}`,
  );
  assert.equal(gate.uses, "$/.github/actions/check-opt-in-property");
  assert.equal(gate.with["opt-in-property"], `\${{ inputs.opt-in-property }}`);
  assert.equal(report.uses, "$/.github/actions/report-online-links");
  assert.equal(report.with.report, lychee.env.REPORT);
  assert.equal(
    report.with["lychee-exit"],
    `\${{ steps.lychee.outputs.exit_code }}`,
  );
  assert.equal(checkout.with["persist-credentials"], false);

  const run = runLycheeStep({
    standardsPath: "standards-dir",
    callerConfig: "lychee.toml",
    extraArgs:
      "--exclude-path '(^|/)plugins/[^/]+/(skills/[^/]+/)?evals/[^/]+/' --exclude-path '(^|/)scripts/fixtures/hooks-lifecycle-table\\.md$'",
    globs: "'**/*.md'",
    exitCode: 2,
  });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.output, "exit_code=2\n");
  assert.equal(run.token, "test-token");
  assert.equal(fs.existsSync(path.dirname(run.reportPath)), true);
  assert.deepEqual(run.argv, [
    "--no-progress",
    "--verbose",
    "--format",
    "json",
    "--output",
    run.reportPath,
    "--config",
    "standards-dir/lychee.toml",
    "--config",
    "lychee.toml",
    "--host-concurrency",
    "4",
    "--host-request-interval",
    "250ms",
    "--max-retries",
    "4",
    "--retry-wait-time",
    "5",
    "--timeout",
    "40",
    "--exclude-path",
    "(^|/)plugins/[^/]+/(skills/[^/]+/)?evals/[^/]+/",
    "--exclude-path",
    "(^|/)scripts/fixtures/hooks-lifecycle-table\\.md$",
    "**/*.md",
  ]);
  assert.equal(run.argv.includes("--offline"), false);
});

test("direct lychee invocation rejects shell injection, malformed quotes, and version mismatches", () => {
  const marker = makeTemporaryDirectory("check-links-online-injection-");
  const pwnedFile = path.join(marker, "pwned");
  const injected = runLycheeStep({
    extraArgs: `--exclude-path '$(touch ${pwnedFile})'`,
    globs: `'**/*.md'`,
  });
  assert.equal(injected.status, 0, injected.log);
  assert.equal(fs.existsSync(pwnedFile), false);
  assert.ok(injected.argv.includes(`$(touch ${pwnedFile})`));

  const matchingWithPrefix = runLycheeStep({
    requestedVersion: "v0.24.2",
    installedVersion: "0.24.2",
  });
  assert.equal(matchingWithPrefix.status, 0, matchingWithPrefix.log);
  assert.equal(matchingWithPrefix.output, "exit_code=0\n");

  const mismatch = runLycheeStep({
    requestedVersion: "v0.23.0",
    installedVersion: "0.24.2",
  });
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.output, "exit_code=2\n");
  assert.equal(mismatch.argv, undefined);
  assert.match(mismatch.log, /does not match the SHA-256 pinned/u);

  const malformed = runLycheeStep({
    extraArgs: "--exclude-path 'unterminated",
  });
  assert.equal(malformed.status, 1);
  assert.equal(malformed.output, "exit_code=2\n");
  assert.equal(malformed.argv, undefined);
});

test("every step after the gate runs only when the gate says so", () => {
  for (const step of [checkout, config, installLychee, lychee]) {
    assert.equal(step.if, "steps.gate.outputs.run == 'true'");
  }
  assert.equal(report.if, "steps.gate.outputs.run == 'true' && !cancelled()");
  assert.equal(dead.if, "steps.gate.outputs.run == 'true' && !cancelled()");
  assert.equal(upload.if, "steps.dead.outputs.artifact != '' && !cancelled()");
});

function runConfig(configInput, { withFile }) {
  const directory = makeTemporaryDirectory("check-links-online-config-");
  const outputPath = path.join(directory, "output");
  if (withFile) fs.writeFileSync(path.join(directory, configInput), "");
  fs.writeFileSync(outputPath, "");
  assert.equal(config.uses, "$/.github/actions/resolve-lychee-config");
  const result = spawnSync(process.execPath, [resolveConfigScript], {
    cwd: directory,
    env: { ...process.env, CONFIG: configInput, GITHUB_OUTPUT: outputPath },
    encoding: "utf8",
  });
  return { status: result.status, output: fs.readFileSync(outputPath, "utf8") };
}

test("the default path layers the caller's lychee.toml over standards'; a named path runs alone", () => {
  assert.equal(standards.uses, "$/.github/actions/download-standards");
  assert.equal(
    standards.if,
    "steps.gate.outputs.run == 'true' && steps.config.outputs.standards == 'true'",
  );
  assert.equal(
    runConfig("lychee.toml", { withFile: false }).output,
    "standards=true\nfile=\n",
  );
  assert.equal(
    runConfig("lychee.toml", { withFile: true }).output,
    "standards=true\nfile=lychee.toml\n",
  );
  assert.equal(
    runConfig("custom.toml", { withFile: false }).output,
    "standards=false\nfile=custom.toml\n",
  );
  const empty = runConfig("", { withFile: false });
  assert.notEqual(empty.status, 0);
  assert.equal(empty.output, "");
  assert.equal(
    lychee.env.STANDARDS_PATH,
    `\${{ steps.config.outputs.standards == 'true' && steps.standards.outputs.path || '' }}`,
  );
  assert.equal(lychee.env.CALLER_CONFIG, `\${{ steps.config.outputs.file }}`);
  const layered = runLycheeStep({
    standardsPath: "standards-dir",
    callerConfig: "lychee.toml",
  });
  assert.equal(layered.status, 0, layered.log);
  const standardsArg = layered.argv.indexOf("standards-dir/lychee.toml");
  const callerArg = layered.argv.indexOf("lychee.toml");
  assert.notEqual(standardsArg, -1);
  assert.ok(callerArg > standardsArg);
});

const recorded = {
  total: 7,
  unique: 7,
  successful: 3,
  unknown: 0,
  unsupported: 0,
  timeouts: 1,
  redirects: 0,
  remaps: 0,
  excludes: 0,
  errors: 3,
  cached: 0,
  success_map: {
    "docs/links.md": [
      {
        url: "http://127.0.0.1:18766/429/y",
        status: { text: "429 Too Many Requests", code: 429 },
        span: { line: 1, column: 2 },
      },
      {
        url: "http://127.0.0.1:18766/503/y",
        status: { text: "503 Service Unavailable", code: 503 },
        span: { line: 2, column: 2 },
      },
      {
        url: "http://127.0.0.1:18766/200/y",
        status: { text: "200 OK", code: 200 },
        span: { line: 4, column: 2 },
      },
    ],
  },
  error_map: {
    "docs/links.md": [
      {
        url: "http://127.0.0.1:18766/404/y",
        status: { text: "Rejected status code: 404 Not Found", code: 404 },
        span: { line: 5, column: 2 },
      },
      {
        url: "http://127.0.0.1:18766/410/y",
        status: { text: "Rejected status code: 410 Gone", code: 410 },
        span: { line: 6, column: 2 },
      },
      {
        url: "http://127.0.0.1:18766/403/y",
        status: { text: "Rejected status code: 403 Forbidden", code: 403 },
        span: { line: 7, column: 2 },
      },
    ],
  },
  timeout_map: {
    "docs/links.md": [
      {
        url: "http://127.0.0.1:18766/hang/y",
        status: { text: "Timeout", details: "Request timed out" },
        span: { line: 3, column: 2 },
      },
    ],
  },
  suggestion_map: {},
  redirect_map: {},
  excluded_map: {},
  detailed_stats: true,
};

function runReport(reportBody, lycheeExit, maxRows = report.with["max-rows"]) {
  const directory = makeTemporaryDirectory("check-links-online-");
  const reportPath = path.join(directory, "report.json");
  const summaryPath = path.join(directory, "summary.md");
  fs.writeFileSync(reportPath, reportBody);
  fs.writeFileSync(summaryPath, "");
  const result = spawnSync("bash", [reportScript], {
    encoding: "utf8",
    env: {
      ...process.env,
      REPORT: reportPath,
      LYCHEE_EXIT: lycheeExit,
      MAX_ROWS: String(maxRows),
      GITHUB_STEP_SUMMARY: summaryPath,
    },
  });
  return {
    status: result.status,
    log: `${result.stdout}${result.stderr}`,
    summary: fs.readFileSync(summaryPath, "utf8"),
  };
}

function section(summary, title) {
  const start = summary.indexOf(`## ${title}`);
  if (start === -1) return "";
  const next = summary.indexOf("\n## ", start + 1);
  return summary.slice(start, next === -1 ? undefined : next);
}

test("broken links fail the job and every list reaches the summary", () => {
  const { status, summary } = runReport(JSON.stringify(recorded), "2");
  assert.equal(status, 1);
  const broken = section(summary, "Broken links");
  assert.match(
    broken,
    /<http:\/\/127\.0\.0\.1:18766\/404\/y> in `docs\/links\.md` at 5:2/u,
  );
  assert.match(broken, /\/410\/y>/u);
  assert.match(broken, /\/403\/y>/u);
  assert.match(section(summary, "Timeouts"), /\/hang\/y>/u);
  const accepted = section(summary, "Accepted 429 and 5xx");
  assert.match(accepted, /^\* \[429\] <http:\/\/127\.0\.0\.1:18766\/429\/y>/mu);
  assert.match(accepted, /^\* \[503\] <http:\/\/127\.0\.0\.1:18766\/503\/y>/mu);
  assert.doesNotMatch(accepted, /\/200\/y>/u);
});

test("timeouts and accepted 429 and 5xx responses are listed without failing the job", () => {
  const { error_map: _broken, ...rest } = recorded;
  const passing = { ...rest, errors: 0, error_map: {} };
  const { status, summary } = runReport(JSON.stringify(passing), "0");
  assert.equal(status, 0);
  assert.equal(section(summary, "Broken links"), "");
  assert.match(section(summary, "Timeouts"), /\/hang\/y>/u);
  assert.match(
    section(summary, "Accepted 429 and 5xx"),
    /\/429\/y>[\s\S]*\/503\/y>/u,
  );
});

test("a run that found no links fails the job", () => {
  const empty = {
    ...recorded,
    total: 0,
    successful: 0,
    errors: 0,
    timeouts: 0,
    success_map: {},
    error_map: {},
    timeout_map: {},
  };
  const { status, log } = runReport(JSON.stringify(empty), "0");
  assert.equal(status, 1);
  assert.match(log, /::error::No links were found\./u);
});

test("an empty report, as lychee leaves after an error, fails with a pointer to the lychee step", () => {
  const { status, log, summary } = runReport("", "1");
  assert.equal(status, 1);
  assert.match(
    log,
    /::error::lychee exited 1 without writing a report: see the 'Check links \(online\)' step log\./u,
  );
  assert.doesNotMatch(log, /No links were found/u);
  assert.equal(summary, "");
});

test("a report that is not JSON fails the job", () => {
  const { status, log } = runReport("not json", "1");
  assert.equal(status, 1);
  assert.match(log, /::error::lychee exited 1 and its report is not JSON/u);
});

test("timeouts that fail the run name the missing accept_timeouts", () => {
  const onlyTimeouts = {
    ...recorded,
    errors: 0,
    error_map: {},
    success_map: {},
  };
  const { status, log, summary } = runReport(JSON.stringify(onlyTimeouts), "2");
  assert.equal(status, 1);
  assert.match(
    log,
    /::error::lychee exited 2: timeouts failed the run: the config does not set accept_timeouts\./u,
  );
  assert.match(summary, /^## Timeouts$/mu);
  assert.match(section(summary, "Timeouts"), /\/hang\/y>/u);
});

test("entries render without a code, without a column, and with odd input names", () => {
  const odd = {
    ...recorded,
    errors: 1,
    error_map: {
      "docs/a`b.md": [
        {
          url: "http://127.0.0.1:18766/reset/y",
          status: {
            text: "Network error",
            details: "connection reset\nby peer",
          },
          span: { line: 9, column: null },
        },
      ],
    },
  };
  const broken = section(
    runReport(JSON.stringify(odd), "2").summary,
    "Broken links",
  );
  assert.equal(
    broken.trim().split("\n").at(-1),
    "* [Network error] <http://127.0.0.1:18766/reset/y> in `` docs/a`b.md `` at 9 | connection reset by peer",
  );
});

test("sections are sorted by input and URL and capped with a remainder line", () => {
  const entry = (n) => ({
    url: `http://127.0.0.1:18766/404/${n}`,
    status: { text: "Rejected status code: 404 Not Found", code: 404 },
    span: { line: 1, column: 2 },
  });
  const many = {
    ...recorded,
    errors: 4,
    error_map: {
      "z.md": [entry("d"), entry("c")],
      "a.md": [entry("b"), entry("a")],
    },
  };
  const broken = section(
    runReport(JSON.stringify(many), "2", 3).summary,
    "Broken links",
  );
  const rows = broken.trim().split("\n").slice(2);
  assert.deepEqual(
    rows.map((row) => row.match(/404\/(\w)>|^\* \+\d+ more$/u)[1] ?? row),
    ["a", "b", "c", "* +1 more"],
  );
});

function runDead(reportBody) {
  const directory = makeTemporaryDirectory("check-links-dead-");
  const reportPath = path.join(directory, "report.json");
  const deadPath = path.join(directory, "out", "dead-links.json");
  const outputPath = path.join(directory, "output.txt");
  fs.writeFileSync(reportPath, reportBody);
  fs.writeFileSync(outputPath, "");
  assert.equal(dead.uses, "$/.github/actions/collect-dead-links");
  const result = spawnSync(process.execPath, [collectDeadLinksScript], {
    encoding: "utf8",
    env: {
      ...process.env,
      REPORT: reportPath,
      DEAD_LINKS: deadPath,
      ARTIFACT: dead.with.artifact,
      GITHUB_OUTPUT: outputPath,
    },
  });
  return {
    status: result.status,
    output: fs.readFileSync(outputPath, "utf8"),
    links: fs.existsSync(deadPath)
      ? JSON.parse(fs.readFileSync(deadPath, "utf8"))
      : undefined,
  };
}

test("the workflow names a short-lived dead-links artifact in its outputs, with no new input", () => {
  assert.deepEqual(Object.keys(workflow.on.workflow_call.outputs), [
    "dead-links-artifact",
    "dead-links-count",
  ]);
  assert.deepEqual(Object.keys(workflow.on.workflow_call.inputs), [
    "runner",
    "timeout-minutes",
    "opt-in-property",
    "config",
    "extra-args",
    "globs",
    "lychee-version",
  ]);
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(upload.with.name, `\${{ steps.dead.outputs.artifact }}`);
  assert.equal(upload.with["retention-days"], 3);
  assert.equal(dead.with.report, lychee.env.REPORT);
  assert.equal(
    path.basename(dead.with["dead-links"]),
    path.basename(upload.with.path),
  );
});

test("broken links become one entry per URL with every location, sorted by URL", () => {
  const twice = structuredClone(recorded);
  twice.error_map["docs/other.md"] = [
    {
      url: "http://127.0.0.1:18766/404/y",
      status: { text: "Rejected status code: 404 Not Found", code: 404 },
      span: { line: 8, column: 1 },
    },
  ];
  const { status, output, links } = runDead(JSON.stringify(twice));
  assert.equal(status, 0);
  assert.match(output, /^artifact=link-check-online-dead-links$/mu);
  assert.match(output, /^count=3$/mu);
  assert.deepEqual(
    links.map((link) => link.url),
    [
      "http://127.0.0.1:18766/403/y",
      "http://127.0.0.1:18766/404/y",
      "http://127.0.0.1:18766/410/y",
    ],
  );
  assert.deepEqual(links[1], {
    url: "http://127.0.0.1:18766/404/y",
    status: 404,
    detail: "Rejected status code: 404 Not Found",
    locations: [
      { path: "docs/links.md", line: 5, column: 2 },
      { path: "docs/other.md", line: 8, column: 1 },
    ],
  });
  assert.doesNotMatch(JSON.stringify(links), /hang|429|503|200\/y/u);
});

test("a run with no broken links uploads an empty list", () => {
  const { status, output, links } = runDead(
    JSON.stringify({ ...recorded, errors: 0, error_map: {} }),
  );
  assert.equal(status, 0);
  assert.match(output, /^count=0$/mu);
  assert.deepEqual(links, []);
});

test("a missing or non-JSON report uploads no artifact", () => {
  for (const body of ["", "not json"]) {
    const { status, output, links } = runDead(body);
    assert.equal(status, 0);
    assert.equal(output, "");
    assert.equal(links, undefined);
  }
});

test("a dispatched run checks links without reading the property", async () => {
  const { outputs, failed, requests } = await runGate({
    eventName: "workflow_dispatch",
    properties: [],
  });
  assert.deepEqual(outputs, { run: "true" });
  assert.deepEqual(failed, []);
  assert.deepEqual(requests, []);
});

test("a scheduled run checks links when the property is true", async () => {
  const { outputs, requests } = await runGate({
    eventName: "schedule",
    properties: [{ property_name: "link-check-online", value: "true" }],
  });
  assert.deepEqual(outputs, { run: "true" });
  assert.equal(
    requests[0].route,
    "GET /repos/{owner}/{repo}/properties/values",
  );
  assert.deepEqual(requests[0].params, { owner: "o", repo: "r" });
});

test("a scheduled run skips when the property is unset or false", async () => {
  for (const properties of [
    [],
    [{ property_name: "link-check-online", value: "false" }],
    [{ property_name: "link-check-online", value: null }],
    [{ property_name: "other", value: "true" }],
  ]) {
    const { outputs, failed } = await runGate({
      eventName: "schedule",
      properties,
    });
    assert.deepEqual(outputs, { run: "false" });
    assert.deepEqual(failed, []);
  }
});

test("a scheduled run whose property read errors fails instead of skipping", async () => {
  await assert.rejects(
    runGate({ eventName: "schedule", properties: new Error("403") }),
    /403/u,
  );
});
