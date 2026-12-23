"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  LaneError,
  readConfig,
  run,
  verifyEnvironment,
  verifyIsolation,
  verifyManagedSettings,
} = require("./lane.cjs");
const {
  FALLBACK_TOKEN,
  SUCCESS,
  TOKEN,
  configEnv,
  legFile,
  readAction,
  root,
  runEnv,
} = require("./lane-test-helpers.cjs");

test("run refuses a loader, TLS or proxy variable before any leg", async () => {
  const dir = path.join(root, "run-unsafe");
  fs.mkdirSync(dir);
  const calls = path.join(dir, "calls.jsonl");
  await assert.rejects(
    () =>
      run({
        ...configEnv({ LANE_WORK_DIR: dir }),
        PATH: process.env.PATH,
        FAKE_CALLS: calls,
        NODE_OPTIONS: "--require /tmp/planted.js",
      }),
    /sets NODE_OPTIONS/u,
  );
  assert.equal(fs.existsSync(calls), false);
});

const PINNED = {
  apiKeyHelper: "",
  allowManagedHooksOnly: true,
  env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
  permissions: { disableBypassPermissionsMode: "disable" },
};

test("verifyManagedSettings needs a root-owned, pinned, non-writable file", async () => {
  const file = path.join(root, "managed-settings.json");
  fs.writeFileSync(file, JSON.stringify(PINNED));
  const asRoot = (mode) => () => ({ uid: 0, mode });
  assert.throws(() => verifyManagedSettings(file), /not owned by root/u);
  assert.doesNotThrow(() =>
    verifyManagedSettings(file, { stat: asRoot(0o100644) }),
  );
  assert.throws(
    () => verifyManagedSettings(file, { stat: asRoot(0o100666) }),
    /writable/u,
  );
  assert.throws(
    () => verifyManagedSettings(path.join(root, "absent.json")),
    /missing/u,
  );
  for (const [settings, refusal] of [
    [{ ...PINNED, apiKeyHelper: undefined }, /does not pin apiKeyHelper/u],
    [{ ...PINNED, env: {} }, /env\.ANTHROPIC_BASE_URL/u],
    [
      { ...PINNED, env: { ANTHROPIC_BASE_URL: "https://proxy.example" } },
      /env\.ANTHROPIC_BASE_URL/u,
    ],
    [{ ...PINNED, permissions: undefined }, /disableBypassPermissionsMode/u],
    [
      { ...PINNED, permissions: { disableBypassPermissionsMode: "enable" } },
      /disableBypassPermissionsMode/u,
    ],
    [
      { ...PINNED, allowManagedHooksOnly: undefined },
      /allowManagedHooksOnly nor disableAllHooks/u,
    ],
    [
      { ...PINNED, allowManagedHooksOnly: false },
      /allowManagedHooksOnly nor disableAllHooks/u,
    ],
    [
      { ...PINNED, allowManagedHooksOnly: "true" },
      /allowManagedHooksOnly nor disableAllHooks/u,
    ],
    [
      { ...PINNED, allowManagedHooksOnly: undefined, disableAllHooks: false },
      /allowManagedHooksOnly nor disableAllHooks/u,
    ],
  ]) {
    fs.writeFileSync(file, JSON.stringify(settings));
    assert.throws(
      () => verifyManagedSettings(file, { stat: asRoot(0o100644) }),
      refusal,
    );
  }
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...PINNED,
      allowManagedHooksOnly: undefined,
      disableAllHooks: true,
    }),
  );
  assert.doesNotThrow(() =>
    verifyManagedSettings(file, { stat: asRoot(0o100644) }),
  );
});

function applyVerdict(settings, loopbackBaseUrl = "") {
  return spawnSync(
    process.execPath,
    [path.join(__dirname, "managed-settings.cjs")],
    {
      env: {
        SETTINGS: JSON.stringify(settings),
        LOOPBACK_BASE_URL: loopbackBaseUrl,
      },
      encoding: "utf8",
    },
  );
}

test("apply-claude-managed-settings writes settings verifyManagedSettings accepts by default", async () => {
  const action = readAction("apply-claude-managed-settings");
  const file = path.join(root, "default-managed-settings.json");
  fs.writeFileSync(file, action.inputs.settings.default);
  assert.doesNotThrow(() =>
    verifyManagedSettings(file, { stat: () => ({ uid: 0, mode: 0o100644 }) }),
  );
  assert.match(
    action.runs.steps[0].run,
    /^node "\$GITHUB_ACTION_PATH\/\.\.\/run-claude-cli\/managed-settings\.cjs"$/mu,
  );
  assert.equal(applyVerdict(PINNED).status, 0);
  assert.notEqual(
    applyVerdict({ ...PINNED, allowManagedHooksOnly: undefined }).status,
    0,
  );
});

const LOOPBACK = "http://127.0.0.1:47100";

const LOOPBACK_V6 = "http://[::1]:47100";

const atLoopback = (url) => ({ ...PINNED, env: { ANTHROPIC_BASE_URL: url } });

const NOT_LOOPBACK = [
  "http://localhost:47100",
  "http://127.0.0.2:47100",
  "http://0.0.0.0:47100",
  "http://proxy.example:47100",
  "https://proxy.example",
  "https://api.anthropic.com",
  "https://127.0.0.1:47100",
  "http://127.0.0.1",
  "http://127.0.0.1:0",
  "http://127.0.0.1:47100/",
  "http://127.0.0.1:47100/v1",
  "http://127.0.0.1:47100?x=1",
  "http://127.0.0.1:47100#x",
  "http://127.1:47100",
  "http://user:pw@127.0.0.1:47100",
  "http://user@[::1]:47100",
  "not a url",
];

test("verifyManagedSettings keeps the public API pin unless loopback-base-url opts in", async () => {
  const file = path.join(root, "loopback-settings.json");
  const stat = () => ({ uid: 0, mode: 0o100644 });
  for (const url of [LOOPBACK, LOOPBACK_V6]) {
    fs.writeFileSync(file, JSON.stringify(atLoopback(url)));
    assert.throws(
      () => verifyManagedSettings(file, { stat }),
      /does not pin env\.ANTHROPIC_BASE_URL to https:\/\/api\.anthropic\.com$/u,
    );
    assert.doesNotThrow(() =>
      verifyManagedSettings(file, { stat, loopbackBaseUrl: url }),
    );
  }
  fs.writeFileSync(file, JSON.stringify(PINNED));
  assert.throws(
    () => verifyManagedSettings(file, { stat, loopbackBaseUrl: LOOPBACK }),
    /does not pin env\.ANTHROPIC_BASE_URL to http:\/\/127\.0\.0\.1:47100$/u,
  );
  fs.writeFileSync(file, JSON.stringify(atLoopback("http://127.0.0.1:47101")));
  assert.throws(
    () => verifyManagedSettings(file, { stat, loopbackBaseUrl: LOOPBACK }),
    /does not pin env\.ANTHROPIC_BASE_URL to http:\/\/127\.0\.0\.1:47100$/u,
  );
});

test("verifyManagedSettings refuses a loopback-base-url that is not exactly http://127.0.0.1:<port> or http://[::1]:<port>", async () => {
  const file = path.join(root, "not-loopback-settings.json");
  const stat = () => ({ uid: 0, mode: 0o100644 });
  for (const url of NOT_LOOPBACK) {
    fs.writeFileSync(file, JSON.stringify(atLoopback(url)));
    assert.throws(
      () => verifyManagedSettings(file, { stat, loopbackBaseUrl: url }),
      (error) =>
        error instanceof LaneError &&
        error.message.startsWith(
          `loopback-base-url ${JSON.stringify(url)} is not exactly`,
        ),
      url,
    );
  }
});

test("verifyIsolation checks the managed settings against loopback-base-url from its environment", async () => {
  const file = path.join(root, "isolation-loopback-settings.json");
  fs.writeFileSync(file, JSON.stringify(atLoopback(LOOPBACK)));
  const options = {
    managedSettings: file,
    dockerSocket: path.join(root, "absent-loopback.sock"),
    stat: () => ({ uid: 0, mode: 0o100644 }),
    spawn: (command) => ({ status: command === "sudo" ? 1 : 0 }),
  };
  assert.doesNotThrow(() =>
    verifyIsolation({ ...options, env: { LANE_LOOPBACK_BASE_URL: LOOPBACK } }),
  );
  assert.throws(
    () => verifyIsolation({ ...options, env: {} }),
    /does not pin env\.ANTHROPIC_BASE_URL to https:\/\/api\.anthropic\.com$/u,
  );
});

test("readConfig takes loopback-base-url only on an api-key leg", async () => {
  assert.equal(readConfig(configEnv()).baseUrl, "https://api.anthropic.com");
  for (const url of [LOOPBACK, LOOPBACK_V6]) {
    assert.equal(
      readConfig(configEnv({ LANE_LOOPBACK_BASE_URL: url })).baseUrl,
      url,
    );
  }
  for (const overrides of [
    { LANE_API_KEY: "", LANE_SUBSCRIPTION_TOKEN: TOKEN },
    { LANE_API_KEY: "", LANE_FALLBACK_TOKEN: FALLBACK_TOKEN },
  ]) {
    assert.throws(
      () =>
        readConfig(
          configEnv({ ...overrides, LANE_LOOPBACK_BASE_URL: LOOPBACK }),
        ),
      (error) =>
        error instanceof LaneError &&
        /^loopback-base-url is allowed only on an api-key leg/u.test(
          error.message,
        ),
    );
  }
  for (const url of NOT_LOOPBACK) {
    assert.throws(
      () => readConfig(configEnv({ LANE_LOOPBACK_BASE_URL: url })),
      (error) =>
        error instanceof LaneError &&
        error.message.startsWith(
          `loopback-base-url ${JSON.stringify(url)} is not exactly`,
        ),
      url,
    );
  }
});

test("run refuses loopback-base-url on a subscription leg before any leg starts", async () => {
  const dir = path.join(root, "run-loopback-subscription");
  const env = runEnv(dir, {
    LANE_API_KEY: "",
    LANE_SUBSCRIPTION_TOKEN: TOKEN,
    LANE_LOOPBACK_BASE_URL: LOOPBACK,
  });
  env.FAKE_SUB = legFile(dir, "sub.jsonl", SUCCESS);
  await assert.rejects(
    () => run(env),
    /loopback-base-url is allowed only on an api-key leg/u,
  );
  assert.equal(fs.existsSync(env.FAKE_CALLS), false);
  assert.equal(fs.existsSync(env.GITHUB_OUTPUT), false);
});

test("both actions take loopback-base-url, empty by default, and pass it to the check", async () => {
  const apply = readAction("apply-claude-managed-settings");
  assert.equal(apply.inputs["loopback-base-url"].default, "");
  assert.equal(
    apply.runs.steps[0].env.LOOPBACK_BASE_URL,
    `\${{ inputs.loopback-base-url }}`,
  );
  const cli = readAction("run-claude-cli");
  for (const id of ["isolation", "run"]) {
    const step = cli.runs.steps.find((s) => s.id === id);
    assert.equal(step.env.LANE_LOOPBACK_BASE_URL, "", id);
    assert.equal(step.env.OPTIONS_JSON, `\${{ inputs.options-json }}`, id);
  }
});

test("apply-claude-managed-settings takes a loopback base URL only through loopback-base-url", async () => {
  for (const url of [LOOPBACK, LOOPBACK_V6]) {
    assert.notEqual(applyVerdict(atLoopback(url)).status, 0);
    assert.equal(applyVerdict(atLoopback(url), url).status, 0);
  }
  assert.notEqual(applyVerdict(PINNED, LOOPBACK).status, 0);
  for (const url of NOT_LOOPBACK) {
    const verdict = applyVerdict(atLoopback(url), url);
    assert.notEqual(verdict.status, 0, url);
    assert.match(
      verdict.stdout,
      /^::error title=apply-claude-managed-settings::loopback-base-url .* is not exactly/mu,
      url,
    );
  }
});

test("verifyEnvironment refuses loader, TLS and proxy variables, NO_PROXY and empty values aside", async () => {
  for (const name of [
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "BASH_ENV",
    "NODE_EXTRA_CA_CERTS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "FTP_PROXY",
  ]) {
    assert.throws(
      () => verifyEnvironment({ PATH: "/usr/bin", [name]: "x" }),
      (error) => error instanceof LaneError && error.message.includes(name),
      name,
    );
  }
  assert.doesNotThrow(() =>
    verifyEnvironment({
      PATH: "/usr/bin",
      NO_PROXY: "localhost",
      no_proxy: "localhost",
      NODE_OPTIONS: "",
      HTTPS_PROXY: "",
      PROXY_HOST: "x",
    }),
  );
});

test("verifyIsolation probes a PID namespace and refuses an unsafe environment", async () => {
  const file = path.join(root, "probe-settings.json");
  fs.writeFileSync(file, JSON.stringify(PINNED));
  const stat = () => ({ uid: 0, mode: 0o100644 });
  const dockerSocket = path.join(root, "absent-probe.sock");
  const probes = [];
  const answer = (bwrap) => (command, args) => {
    if (command === "sudo") return { status: 1 };
    probes.push(args);
    return bwrap;
  };
  assert.doesNotThrow(() =>
    verifyIsolation({
      managedSettings: file,
      env: {},
      dockerSocket,
      stat,
      spawn: answer({ status: 0 }),
    }),
  );
  assert.deepEqual(probes, [
    ["--unshare-pid", "--dev-bind", "/", "/", "true"],
    ["-V"],
  ]);
  assert.throws(
    () =>
      verifyIsolation({
        managedSettings: file,
        env: {},
        dockerSocket,
        stat,
        spawn: answer({ status: 1 }),
      }),
    /cannot create a PID namespace.*Docker's default seccomp profile.*apparmor_restrict_unprivileged_userns=0/u,
  );
  const missing = Object.assign(new Error("spawnSync bwrap ENOENT"), {
    code: "ENOENT",
  });
  assert.throws(
    () =>
      verifyIsolation({
        managedSettings: file,
        env: {},
        dockerSocket,
        stat,
        spawn: answer({ status: null, error: missing }),
      }),
    /bubblewrap is missing/u,
  );
  assert.throws(
    () =>
      verifyIsolation({
        managedSettings: file,
        env: { LD_PRELOAD: "/tmp/planted.so" },
        dockerSocket,
        stat,
        spawn: answer({ status: 0 }),
      }),
    /sets LD_PRELOAD/u,
  );
});

test("verifyIsolation fails closed on a missing socat unless the sandbox is off", async () => {
  const file = path.join(root, "socat-settings.json");
  fs.writeFileSync(file, JSON.stringify(PINNED));
  const options = {
    managedSettings: file,
    dockerSocket: path.join(root, "absent-socat.sock"),
    stat: () => ({ uid: 0, mode: 0o100644 }),
  };
  const missing = Object.assign(new Error("spawnSync socat ENOENT"), {
    code: "ENOENT",
  });
  const answer = (socat) => (command) => {
    if (command === "sudo") return { status: 1 };
    if (command === "socat") return socat;
    return { status: 0 };
  };
  for (const env of [{}, { LANE_SANDBOX: "true" }]) {
    assert.throws(
      () =>
        verifyIsolation({
          ...options,
          env,
          spawn: answer({ status: null, error: missing }),
        }),
      /: socat is missing or does not run \(ENOENT\): Claude Code's sandbox needs it for its network proxy.*set the sandbox input to false$/u,
    );
    assert.throws(
      () => verifyIsolation({ ...options, env, spawn: answer({ status: 1 }) }),
      /: socat is missing or does not run \(exit 1\)/u,
    );
    assert.doesNotThrow(() =>
      verifyIsolation({ ...options, env, spawn: answer({ status: 0 }) }),
    );
  }
  assert.doesNotThrow(() =>
    verifyIsolation({
      ...options,
      env: { LANE_SANDBOX: "false" },
      spawn: answer({ status: null, error: missing }),
    }),
  );
  assert.throws(
    () =>
      verifyIsolation({
        ...options,
        env: { LANE_SANDBOX: "maybe" },
        spawn: answer({ status: 0 }),
      }),
    /: sandbox "maybe" is not true, false or empty$/u,
  );
});

test("verifyIsolation refuses a writable docker socket", async () => {
  const file = path.join(root, "isolation-settings.json");
  fs.writeFileSync(file, JSON.stringify(PINNED));
  const spawn = (command) => ({ status: command === "sudo" ? 1 : 0 });
  const io = { stat: () => ({ uid: 0, mode: 0o100644 }), spawn, env: {} };
  const socket = path.join(root, "docker.sock");
  fs.writeFileSync(socket, "");
  assert.throws(
    () =>
      verifyIsolation({ managedSettings: file, dockerSocket: socket, ...io }),
    /docker\.sock is writable/u,
  );
  fs.chmodSync(socket, 0o444);
  assert.doesNotThrow(() =>
    verifyIsolation({ managedSettings: file, dockerSocket: socket, ...io }),
  );
  assert.doesNotThrow(() =>
    verifyIsolation({
      managedSettings: file,
      dockerSocket: path.join(root, "absent.sock"),
      ...io,
    }),
  );
});
