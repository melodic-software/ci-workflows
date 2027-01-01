"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { main } = require("./check-runner-roles.cjs");
const { loadStandardsEngine, STANDARDS_ROOT } = require("./standards-checkout-fixture.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const engine = loadStandardsEngine("components/runner-roles/check-runner-roles.mjs");
const { checkRunnerRoles, loadRunnerRolesCatalog } = engine;

const REPO_ROOT = path.join(__dirname, "..", "..");
const CHOSEN = `\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || (contains(inputs.runner-role, 'LIGHT') && 'ubuntu-slim' || 'ubuntu-24.04') }}`;
const ROLE_FALLBACKS = Object.freeze({
  LIGHT: "ubuntu-slim",
  BUILD: "ubuntu-24.04",
  AGENT: "ubuntu-24.04",
  HOSTED_LIGHT: "ubuntu-slim",
  HOSTED_BUILD: "ubuntu-24.04",
});
const VARIABLES = Object.freeze(
  Object.fromEntries(
    Object.entries(ROLE_FALLBACKS).map(([role, runner]) => [`RUNNER_ROLE_${role}`, runner]),
  ),
);

let repositoryWorkflows;
function parsedRepositoryWorkflows() {
  repositoryWorkflows ??= fs
    .globSync(".github/workflows/*.yml", { cwd: REPO_ROOT })
    .map((file) => [
      path.basename(file),
      parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, file), "utf8")),
    ]);
  return repositoryWorkflows;
}

const named = (role, fallback = ROLE_FALLBACKS[role] ?? "ubuntu-24.04") =>
  `\${{ vars.RUNNER_ROLE_${role} || '${fallback}' }}`;

function job(runsOn, lines = [], { minutes = 5, permissions = "{}" } = {}) {
  return [
    "  a:",
    `    runs-on: ${runsOn}`,
    `    timeout-minutes: ${minutes}`,
    ...(permissions === null ? [] : [`    permissions: ${permissions}`]),
    ...lines.map((line) => `    ${line}`),
    "    steps:",
    "      - run: echo",
  ].join("\n");
}

const call = (...inputs) =>
  [
    "  a:",
    "    uses: melodic-software/ci-workflows/.github/workflows/run-checks.yml@main",
    "    with:",
    ...inputs.map((line) => `      ${line}`),
  ].join("\n");

function writeWorkflow(text) {
  const root = makeTemporaryDirectory("check-runner-roles-");
  const directory = path.join(root, ".github/workflows");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "ci.yml"), text);
  return root;
}

const makeRepository = (jobs, header = "") =>
  writeWorkflow(`name: CI\non: push\n${header}jobs:\n${jobs}\n`);

function check(jobs, { header, ...options } = {}) {
  return checkRunnerRoles({
    root: makeRepository(jobs, header),
    isPublic: false,
    variables: VARIABLES,
    ...options,
  })
    .findings.map(({ message }) => message)
    .join("\n");
}

function accepts(jobs, options) {
  assert.equal(check(jobs, options), "");
}

function refuses(jobs, pattern, options) {
  assert.match(check(jobs, options), pattern);
}

const withEnv = (role, value) => job(named(role), ["env:", `  KEY: ${value}`]);

test("a job names one of the five roles in the exact form", () => {
  for (const role of ["LIGHT", "BUILD", "AGENT", "HOSTED_LIGHT", "HOSTED_BUILD"])
    accepts(job(named(role)));
  refuses(job(named("HUGE")), /unknown runner role 'HUGE'/u);
  refuses(job(`\${{vars.RUNNER_ROLE_LIGHT || 'ubuntu-slim'}}`), /no runner role/u);
  refuses(job(`\${{ vars.RUNNER_ROLE_LIGHT }}`), /no runner role/u);
  refuses(job(`["${named("LIGHT")}"]`), /no runner role/u);
  for (const role of ["LIGHT", "HOSTED_LIGHT"]) {
    accepts(job(named(role, "ubuntu-24.04")));
    refuses(
      job(named(role, "ubuntu-latest")),
      new RegExp(`falls back to 'ubuntu-latest'; ${role} falls back to 'ubuntu-slim'`, "u"),
    );
  }
  for (const role of ["BUILD", "AGENT", "HOSTED_BUILD"])
    refuses(
      job(named(role, "ubuntu-slim")),
      new RegExp(`falls back to 'ubuntu-slim'; ${role} falls back to 'ubuntu-24\\.04'`, "u"),
    );
});

test("a role a matrix picks is refused until a repository needs it", () => {
  refuses(
    job(`\${{ vars[format('RUNNER_ROLE_{0}', matrix.role)] || 'ubuntu-24.04' }}`, [
      "strategy:",
      "  matrix:",
      "    role: [LIGHT]",
    ]),
    /no runner role/u,
  );
});

test("a repository that is not public needs all five variables, whatever roles it names", () => {
  for (const [name, expectedFallback] of Object.entries(VARIABLES)) {
    const { [name]: _, ...variables } = VARIABLES;
    refuses(
      job(named("LIGHT")),
      new RegExp(`${name} is missing, so its jobs run on ${expectedFallback}`, "u"),
      { variables },
    );
  }
  accepts(job(named("LIGHT")), { isPublic: true, variables: {} });
});

test("a hosted role's variable holds a GitHub label; the other roles may leave", () => {
  const other = "third-party-x64";
  refuses(job(named("LIGHT")), /HOSTED_BUILD holds 'third-party-x64'/u, {
    variables: { ...VARIABLES, RUNNER_ROLE_HOSTED_BUILD: other },
  });
  refuses(job(named("LIGHT")), /HOSTED_LIGHT holds 'melodic-ubuntu/u, {
    variables: { ...VARIABLES, RUNNER_ROLE_HOSTED_LIGHT: "melodic-ubuntu-24.04-x64" },
  });
  accepts(job(named("LIGHT")), { variables: { ...VARIABLES, RUNNER_ROLE_BUILD: other } });
  accepts(job(named("LIGHT")), {
    variables: {
      ...VARIABLES,
      RUNNER_ROLE_HOSTED_BUILD: "ubuntu-24.04-arm",
      RUNNER_ROLE_HOSTED_LIGHT: "ubuntu-24.04-arm",
    },
  });
});

test("a movable role writes only issues and pull requests, and declares it", () => {
  const permissions = "{ contents: read, issues: write, pull-requests: write }";
  accepts(job(named("BUILD"), [], { permissions }));
  for (const [granted, held] of [
    ["{ contents: write }", /contents: write/u],
    ["{ id-token: write }", /id-token: write/u],
    ["read-all", /permissions: read-all/u],
    [null, /undeclared permissions/u],
  ]) {
    for (const role of ["LIGHT", "BUILD", "AGENT"])
      refuses(job(named(role), [], { permissions: granted }), held);
    accepts(job(named("HOSTED_LIGHT"), [], { permissions: granted }));
  }
  accepts(job(named("BUILD"), [], { permissions: null }), { header: "permissions: {}\n" });
});

test("a deployment environment needs a hosted role or AGENT", () => {
  const environment = ["environment: production"];
  refuses(job(named("BUILD"), environment), /a deployment environment/u);
  accepts(job(named("AGENT"), environment));
  accepts(job(named("HOSTED_BUILD"), environment));
});

test("a movable role reads no stored secret, however it is spelled", () => {
  for (const expression of [
    `\${{ secrets.DEPLOY_KEY }}`,
    `\${{ Secrets.DEPLOY_KEY }}`,
    `\${{ secrets['DEPLOY_KEY'] }}`,
    `\${{ secrets[format('DEPLOY_{0}', 'KEY')] }}`,
    `\${{ toJSON(secrets) }}`,
    `"\${{ format('{{0}}', secrets.DEPLOY_KEY) }}"`,
    `"\${{\\nsecrets.DEPLOY_KEY }}"`,
  ]) {
    refuses(withEnv("BUILD", expression), /secret/u);
    accepts(withEnv("HOSTED_BUILD", expression));
  }
  refuses(job(named("BUILD")), /secret DEPLOY_KEY/u, {
    header: `env:\n  KEY: \${{ secrets.DEPLOY_KEY }}\n`,
  });
});

test("GITHUB_TOKEN and the word secrets outside the context pass", () => {
  accepts(withEnv("BUILD", `\${{ secrets.GITHUB_TOKEN }}`));
  accepts(withEnv("BUILD", `\${{ needs.scan.outputs.secrets }}`));
  accepts(withEnv("BUILD", `\${{ format('secrets {0}', github.sha) }}`));
  accepts(job(named("BUILD"), ["name: Scan secrets and code"]));
});

test("only AGENT holds model keys, and no other secret", () => {
  const modelKey = `\${{ secrets.OPENAI_API_KEY }}`;
  accepts(withEnv("AGENT", modelKey));
  refuses(withEnv("BUILD", modelKey), /secret OPENAI_API_KEY/u);
  refuses(withEnv("AGENT", `\${{ secrets.DEPLOY_KEY }}`), /secret DEPLOY_KEY/u);
});

test("a job whose caller picks the role is safe on every role", () => {
  accepts(job(CHOSEN, [], { minutes: 15 }));
  refuses(
    job(`\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || 'ubuntu-24.04' }}`, [], {
      minutes: 15,
    }),
    /falls back to 'ubuntu-24\.04'/u,
  );
  refuses(
    job(`\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || 'ubuntu-slim' }}`, [], {
      minutes: 15,
    }),
    /falls back to 'ubuntu-slim'/u,
  );
  refuses(
    job(
      `\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || (contains(inputs.runner-role, 'LIGHT') && 'ubuntu-24.04' || 'ubuntu-slim') }}`,
      [],
      { minutes: 15 },
    ),
    /unexpected fallback expression/u,
  );
  refuses(job(CHOSEN, [], { permissions: "{ contents: write }" }), /contents: write/u);
  refuses(
    job(CHOSEN, ["env:", `  KEY: \${{ secrets.OPENAI_API_KEY }}`]),
    /secret OPENAI_API_KEY on a role its caller chooses/u,
  );
  refuses(job(CHOSEN, ["container: node:24"]), /runs a container/u);
  refuses(job(CHOSEN, [], { minutes: 30 }), /timeout-minutes of 15 or less/u);
});

test("containers and services run only on roles that allow containers", () => {
  for (const lines of [["container: node:24"], ["services:", "  db:", "    image: postgres:18"]]) {
    for (const role of ["BUILD", "HOSTED_BUILD", "AGENT"]) accepts(job(named(role), lines));
    for (const role of ["LIGHT", "HOSTED_LIGHT"])
      refuses(job(named(role), lines), /runs a container/u);
  }
});

test("a small role needs a limit of 15 minutes or less", () => {
  for (const role of ["LIGHT", "HOSTED_LIGHT"]) {
    accepts(job(named(role), [], { minutes: 15 }));
    refuses(job(named(role), [], { minutes: 16 }), /timeout-minutes of 15/u);
    refuses(job(named(role), [], { minutes: "" }), /timeout-minutes of 15/u);
  }
  accepts(job(named("BUILD"), [], { minutes: 45 }));
});

test("a caller passes only a known role", () => {
  accepts(call("runner-role: LIGHT"));
  refuses(call("runner-role: HUGE"), /unknown runner role 'HUGE'/u);
  refuses(call(`runner-role: \${{ inputs.size }}`), /unknown runner role/u);
});

test("a platform label is for a public repository's platform checks", () => {
  const matrix = (labels) =>
    job(`\${{ matrix.os }}`, ["strategy:", "  matrix:", `    os: [${labels}]`]);
  const platforms = matrix("ubuntu-24.04, windows-2025, macos-26");
  accepts(platforms, { isPublic: true });
  accepts(job("ubuntu-24.04-arm"), { isPublic: true });
  refuses(platforms, /no runner role/u);
  refuses(job("ubuntu-24.04-arm"), /no runner role/u);
  refuses(matrix("ubuntu-latest, windows-2025"), /no runner role/u, { isPublic: true });
  refuses(job("ubuntu-24.04"), /no runner role/u, { isPublic: true });
});

test("a matrix that names a platform is read in full, whatever its form", () => {
  const matrix = (...lines) =>
    job(`\${{ matrix.os }}`, ["strategy:", "  matrix:", ...lines.map((line) => `    ${line}`)]);
  const isPublic = true;
  const include = (entry) => ["include:", `  - ${entry}`];
  const platforms = "os: [ubuntu-24.04, windows-2025]";
  accepts(matrix(platforms, ...include("os: macos-26")), { isPublic });
  accepts(matrix(platforms, ...include("shell: pwsh")), { isPublic });
  for (const lines of [
    ["os: [ubuntu-24.04]"],
    [`os: \${{ fromJSON(inputs.os) }}`, ...include("os: windows-2025")],
    [`\${{ inputs.key }}: [self-hosted]`, ...include("os: windows-2025")],
    [platforms, `include: \${{ fromJSON(inputs.more) }}`],
    [platforms, "include:", `  - \${{ fromJSON(inputs.entry) }}`],
    [platforms, ...include("OS: self-hosted")],
    [platforms, "Include:", "  - os: self-hosted"],
    [platforms, ...include(`\${{ inputs.key }}: self-hosted`)],
    [platforms, "OS: [self-hosted]"],
  ])
    refuses(matrix(...lines), /no runner role/u, { isPublic });
  refuses(
    job(`\${{ matrix.os }}`, ["strategy:", `  matrix: \${{ fromJSON(inputs.matrix) }}`]),
    /no runner role/u,
    { isPublic },
  );
});

test("the name of a passed input is read without its case", () => {
  refuses(call("Runner: ubuntu-24.04"), /passes 'runner'/u);
  refuses(call("Runner-Role: HUGE"), /unknown runner role 'HUGE'/u);
  accepts(call("Runner-Role: LIGHT"));
});

test("a label, an old expression and a passed runner are refused everywhere", () => {
  for (const isPublic of [true, false]) {
    for (const input of ["runner", "agent-runner", "control-runner"])
      refuses(call(`${input}: ubuntu-24.04`), new RegExp(`passes '${input}'`, "u"), { isPublic });
    for (const text of [
      "ubuntu-24.04",
      "ubuntu-slim",
      "ubuntu-latest",
      `\${{ inputs.runner }}`,
      `\${{ vars.PRIVATE_CI_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
    ])
      refuses(job(text), /no runner role/u, { isPublic });
  }
});

test("a finding names the job's line, and an unreadable file is a finding", () => {
  const root = makeRepository(job("ubuntu-latest"));
  fs.writeFileSync(path.join(root, ".github/workflows/bad.yaml"), "jobs: [");
  const { findings, checkedWorkflows } = checkRunnerRoles({ root, isPublic: true });
  assert.equal(checkedWorkflows, 2);
  assert.deepEqual(
    findings.map(({ file, line }) => [file, line]),
    [
      [".github/workflows/bad.yaml", undefined],
      [".github/workflows/ci.yml", 4],
    ],
  );
});

test("empty variables fail a private repository instead of skipping it", () => {
  const root = makeRepository(job(named("LIGHT")));
  const run = (visibility, variables) => {
    const lines = [];
    const env = {
      INPUT_ROOT: root,
      INPUT_VISIBILITY: visibility,
      "INPUT_STANDARDS-ROOT": STANDARDS_ROOT,
      INPUT_VARIABLES: variables,
    };
    return { status: main(env, (line) => lines.push(line)), lines };
  };
  for (const variables of ["", "{}", "null"]) {
    const { status, lines } = run("private", variables);
    assert.equal(status, 1);
    assert.match(
      lines[0],
      /^::error title=runner-roles::The variable RUNNER_ROLE_LIGHT is missing/u,
    );
  }
  assert.equal(run("", "").status, 1);
  assert.equal(run("private", JSON.stringify(VARIABLES)).status, 0);
  assert.equal(run("public", "").status, 0);
});

test("the action runs the check from its own folder", () => {
  const action = path.join(REPO_ROOT, ".github/actions/check-runner-roles");
  const { status, stdout } = spawnSync(process.execPath, [path.join(action, "index.cjs")], {
    encoding: "utf8",
    env: {
      ...process.env,
      INPUT_ROOT: makeRepository(job("ubuntu-latest")),
      "INPUT_STANDARDS-ROOT": STANDARDS_ROOT,
      INPUT_VISIBILITY: "public",
      INPUT_VARIABLES: "",
    },
  });
  assert.equal(status, 1);
  assert.match(stdout, /::error file=\.github\/workflows\/ci\.yml,line=4/u);
});

test("this repository's workflows pass", () => {
  assert.deepEqual(checkRunnerRoles({ root: REPO_ROOT, isPublic: true }).findings, []);
});

test("a reusable workflow may forward its own runner-role input to an internal helper workflow only", () => {
  const checkRaw = (text) =>
    checkRunnerRoles({ root: writeWorkflow(text), isPublic: false, variables: VARIABLES })
      .findings.map(({ message }) => message)
      .join("\n");
  const forwarded = `name: Checks
on:
  workflow_call:
    inputs:
      runner-role:
        type: string
        default: LIGHT
jobs:
  helper:
    uses: $/.github/workflows/_helper.yml
    with:
      runner-role: \${{ inputs.runner-role }}
`;
  assert.equal(checkRaw(forwarded), "");
  assert.match(
    checkRaw(forwarded.replace("_helper.yml", "public-helper.yml")),
    /passes unknown runner role '\$\{\{ inputs\.runner-role \}\}'/u,
  );
  assert.match(
    checkRaw(
      forwarded.replace(
        "workflow_call:\n    inputs:\n      runner-role:\n        type: string\n        default: LIGHT",
        "pull_request:",
      ),
    ),
    /passes unknown runner role '\$\{\{ inputs\.runner-role \}\}'/u,
  );
});

test("every LIGHT and HOSTED_LIGHT job falls back to ubuntu-slim, except two that each review waits for", () => {
  const reviewWaitsFor = {
    "_resolve-pr-context.yml::resolve-pr-context": "ubuntu-24.04",
    "review-pull-request.yml::publish-pipeline-verdict": "ubuntu-24.04",
  };
  const violations = parsedRepositoryWorkflows().flatMap(([name, workflow]) => {
    return Object.entries(workflow.jobs ?? {}).flatMap(([jobId, target]) => {
      const expected = reviewWaitsFor[`${name}::${jobId}`] ?? "ubuntu-slim";
      const runsOn = typeof target["runs-on"] === "string" ? target["runs-on"] : "";
      const match = /^\$\{\{ vars\.RUNNER_ROLE_(LIGHT|HOSTED_LIGHT) \|\| '([^']+)' \}\}$/u.exec(
        runsOn,
      );
      return match && match[2] !== expected
        ? [`${name}::${jobId} (${match[1]} -> '${match[2]}')`]
        : [];
    });
  });
  assert.deepEqual(violations, []);
});

test("run-checks checks the roles on every run, and keeps variables out of public logs", () => {
  const workflow = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/run-checks.yml"), "utf8"),
  );
  const step = workflow.jobs["run-checks"].steps
    .flatMap((entry) => entry?.parallel ?? [entry])
    .find(({ id }) => id === "runner_roles");
  assert.equal(step.if, `\${{ !cancelled() && github.repository_owner == 'melodic-software' }}`);
  assert.deepEqual(step.with, {
    variables: `\${{ (github.event.repository.visibility == 'private' || github.event.repository.visibility == 'internal') && toJSON(vars) || '' }}`,
    "standards-root": `\${{ steps.standards.outputs.path }}`,
  });
  const action = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/actions/check-runner-roles/action.yml"), "utf8"),
  );
  assert.equal(action.inputs.visibility.default, `\${{ github.event.repository.visibility }}`);
  assert.equal(action.inputs.strict.default, "false");
  assert.equal(action.inputs["standards-root"].required, true);
});

test("strict mode requires exact SSOT fallbacks and works through INPUT_STRICT", () => {
  for (const role of ["LIGHT", "HOSTED_LIGHT"]) {
    refuses(
      job(named(role, "ubuntu-24.04")),
      new RegExp(`falls back to 'ubuntu-24\\.04'; ${role} falls back to 'ubuntu-slim'`, "u"),
      { strict: true },
    );
    accepts(job(named(role, "ubuntu-slim")), { strict: true });
  }
  const root = makeRepository(job(named("LIGHT", "ubuntu-24.04")));
  const lines = [];
  assert.equal(
    main(
      {
        INPUT_ROOT: root,
        INPUT_VISIBILITY: "internal",
        "INPUT_STANDARDS-ROOT": STANDARDS_ROOT,
        INPUT_VARIABLES: JSON.stringify(VARIABLES),
        INPUT_STRICT: "true",
      },
      (line) => lines.push(line),
    ),
    1,
  );
  assert.match(lines[0], /falls back to 'ubuntu-24\.04'; LIGHT falls back to 'ubuntu-slim'/u);
});

test("jobLine locates jobs with trailing comments, quotes, and 4-space indentation", () => {
  const root = writeWorkflow(
    [
      "name: CI",
      "on: push",
      "jobs: # workflow jobs",
      "    'quoted-job': # inline comment",
      "      runs-on: ubuntu-latest",
      "      steps:",
      "        - run: echo",
      "",
    ].join("\n"),
  );
  const { findings } = checkRunnerRoles({ root, isPublic: true });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 4);
});

test("loads role capabilities and model secret groups from standards runner-roles.json", () => {
  const standardsRoot = makeTemporaryDirectory("check-runner-roles-ssot-");
  const catalogFile = path.join(standardsRoot, "components/runner-roles/runner-roles.json");
  fs.mkdirSync(path.dirname(catalogFile), { recursive: true });
  fs.writeFileSync(
    catalogFile,
    JSON.stringify({
      schemaVersion: 2,
      roles: [
        {
          role: "LIGHT",
          defaultRunner: "ubuntu-slim",
          credentialsAllowed: false,
          capabilities: {
            compute: "light",
            containers: false,
            trustBoundary: "untrusted-spillover",
          },
        },
        {
          role: "AGENT",
          defaultRunner: "ubuntu-24.04",
          credentialsAllowed: false,
          capabilities: {
            compute: "standard",
            containers: false,
            trustBoundary: "untrusted-spillover",
            allowedSecretGroups: ["modelCredentials"],
          },
        },
      ],
      secretGroups: {
        modelCredentials: { requireHostedRole: false, secrets: ["CUSTOM_SSOT_MODEL_TOKEN"] },
      },
    }),
  );

  const catalog = loadRunnerRolesCatalog({ standardsRoot, strict: true });
  assert.equal(catalog.source, catalogFile);
  assert.equal(catalog.modelSecrets.has("CUSTOM_SSOT_MODEL_TOKEN"), true);
  assert.equal(catalog.modelSecrets.has("OPENAI_API_KEY"), false);
  accepts(withEnv("AGENT", `\${{ secrets.CUSTOM_SSOT_MODEL_TOKEN }}`), {
    standardsRoot,
    isPublic: true,
    variables: {},
  });
  refuses(withEnv("AGENT", `\${{ secrets.OPENAI_API_KEY }}`), /secret OPENAI_API_KEY/u, {
    standardsRoot,
    isPublic: true,
    variables: {},
  });
});

test("fails when the standards checkout has no usable runner-roles.json", () => {
  const root = makeRepository(job(named("LIGHT")));
  const cases = [
    [null, /ENOENT/u],
    ["{", /JSON/u],
    [JSON.stringify({ roles: [] }), /it lists no roles/u],
    [JSON.stringify({ roles: [{ name: "LIGHT" }] }), /it lists no roles/u],
    [JSON.stringify({ roles: [{ role: "LIGHT" }] }), /it lists no model secrets/u],
  ];
  for (const [text, reason] of cases) {
    const standardsRoot = makeTemporaryDirectory("check-runner-roles-unusable-");
    if (text !== null) {
      const directory = path.join(standardsRoot, "components/runner-roles");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "runner-roles.json"), text);
    }
    const lines = [];
    const env = {
      INPUT_ROOT: root,
      INPUT_VISIBILITY: "public",
      "INPUT_STANDARDS-ROOT": standardsRoot,
    };
    assert.equal(
      engine.main([], env, (line) => lines.push(line)),
      1,
    );
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      /^::error title=runner-roles::The shared runner roles could not be read/u,
    );
    assert.match(lines[0], reason);
  }
});

test("no shared workflow has a runner input", () => {
  const found = parsedRepositoryWorkflows().flatMap(([name, { on }]) => {
    const inputs = on?.workflow_call?.inputs ?? {};
    return ["runner", "agent-runner", "control-runner"]
      .filter((input) => Object.hasOwn(inputs, input))
      .map((input) => `${name} ${input}`);
  });
  assert.deepEqual(found, []);
});

test("a finding names the job's line when an earlier job holds a key of the same name", () => {
  const root = makeRepository(
    [
      job(named("BUILD"), ["services:", "  db:", "    image: postgres:18"]),
      "  db:",
      "    runs-on: ubuntu-latest",
    ].join("\n"),
  );
  const { findings } = checkRunnerRoles({ root, isPublic: true });
  assert.deepEqual(
    findings.map(({ line }) => line),
    [13],
  );
});
