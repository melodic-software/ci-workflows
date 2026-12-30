"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const SCRIPT = path.join(__dirname, "../actions/scan-upload/scan.cjs");
const readAction = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, `../actions/${name}/action.yml`), "utf8"));
const PLANTED = ["gh", "p_", "FAKE".repeat(9)].join("");
const HEX32 = "c".repeat(32);
const HEX64 = "d".repeat(64);

const GATE = `
const hex = (n) => new RegExp(\`(?<![0-9a-f])[0-9a-f]{\${n}}(?![0-9a-f])\`, "i");
const r2 = (text) => text.split("\\n").some((line) => hex(32).test(line) && hex(64).test(line));
const rule = (text) => (text.includes("FAKE".repeat(9)) ? "GitHub token" : r2(text) ? "R2 key pair" : null);
export function scanLeak(bytes) {
  const block = rule(Buffer.from(bytes).toString("latin1"));
  return block ? { block, credential: true } : {};
}
`;
const FINGERPRINT = `
export function hitFingerprint(bytes, block, where) {
  const lines = Buffer.from(bytes).toString("latin1").split("\\n");
  const line = lines.findIndex((text) => scanLeak(Buffer.from(text)).block === block) + 1;
  return \`- rule \\\`\${block}\\\`, path \\\`\${where}\\\`, line \${line}\\n\`;
}
`;

function gateFile(dir, text = GATE + FINGERPRINT) {
  const file = path.join(dir, "publish-gate.mjs");
  fs.writeFileSync(file, text);
  return file;
}

function run(dir, paths, extra = {}) {
  const output = path.join(dir, "github-output");
  const summary = path.join(dir, "step-summary");
  const temp = path.join(dir, "runner-temp");
  fs.writeFileSync(output, "");
  fs.writeFileSync(summary, "");
  fs.mkdirSync(temp, { recursive: true });
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: temp,
      SCAN_PATHS: paths,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      ...extra,
    },
    encoding: "utf8",
  });
  return {
    ...result,
    outputs: fs.readFileSync(output, "utf8"),
    summary: fs.readFileSync(summary, "utf8"),
  };
}

function withheld(result, label) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.outputs, "", "a withheld upload sets no clean output");
  assert.match(result.stdout, new RegExp(`::error::scan-upload: ${label}`, "u"));
  assert.ok(
    !`${result.stdout}${result.stderr}${result.summary}`.includes(PLANTED),
    "the matched value is never printed",
  );
}

test("the caller's gate is imported from a read-only copy under RUNNER_TEMP, the bytes it checked", () => {
  const dir = makeTemporaryDirectory("scan-gate-copy-");
  const gate = gateFile(dir);
  fs.writeFileSync(path.join(dir, "reply.txt"), "a clean reply\n");
  const result = run(dir, path.join(dir, "reply.txt"), { SCAN_GATE: gate });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const temp = path.join(dir, "runner-temp");
  const copies = fs.readdirSync(temp).filter((name) => name.startsWith("publish-gate-"));
  assert.equal(copies.length, 1);
  const copy = path.join(temp, copies[0], "publish-gate.mjs");
  assert.equal(fs.readFileSync(copy, "utf8"), fs.readFileSync(gate, "utf8"));
  assert.equal(fs.statSync(copy).mode & 0o777, 0o444);
});

test("SCAN_GATE scans with the caller's gate, relative to the workspace, and fetches nothing", () => {
  const dir = makeTemporaryDirectory("scan-gate-");
  gateFile(dir);
  fs.writeFileSync(path.join(dir, "reply.txt"), "a clean reply\n");
  const result = run(dir, path.join(dir, "reply.txt"), {
    SCAN_GATE: "publish-gate.mjs",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.outputs, "clean=true\n");
  assert.equal(result.stdout, "scan-upload: 1 file(s) clean\n", "no fetched gate is announced");
  fs.writeFileSync(path.join(dir, "handoff.json"), `{"review":"${PLANTED}"}\n`);
  withheld(
    run(dir, path.join(dir, "handoff.json"), { SCAN_GATE: "publish-gate.mjs" }),
    "GitHub token; nothing is uploaded. Rotate this credential",
  );
});

test("a caller's gate that imports more than node builtins, or is absent, withholds the upload", () => {
  const dir = makeTemporaryDirectory("scan-gate-imports-");
  gateFile(dir, `import "./elsewhere.mjs";\n${GATE}`);
  fs.writeFileSync(path.join(dir, "reply.txt"), "a clean reply\n");
  withheld(
    run(dir, path.join(dir, "reply.txt"), { SCAN_GATE: "publish-gate.mjs" }),
    "no finished scan \\(Error\\); nothing is uploaded",
  );
  withheld(
    run(dir, path.join(dir, "reply.txt"), { SCAN_GATE: "absent.mjs" }),
    "no finished scan \\(Error\\); nothing is uploaded",
  );
});

test("a block writes the gate's fingerprint to the summary, headed by what it withholds", () => {
  const dir = makeTemporaryDirectory("scan-fingerprint-");
  const gate = gateFile(dir);
  fs.mkdirSync(path.join(dir, "out", "nested"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "out", "nested", "handoff.json"),
    `{\n  "review": "${PLANTED}"\n}\n`,
  );
  const whole = run(dir, path.join(dir, "out"), { SCAN_GATE: gate });
  withheld(whole, "GitHub token");
  assert.equal(
    whole.summary,
    "### scan-upload withheld the upload\n\n- rule `GitHub token`, path `nested/handoff.json`, line 2\n\n",
  );
  const part = run(dir, path.join(dir, "out"), {
    SCAN_GATE: gate,
    SCAN_WITHHOLDS: "the telemetry is left out and the transcript still uploads",
  });
  withheld(part, "GitHub token; the telemetry is left out and the transcript still uploads");
  assert.match(
    part.summary,
    /^### scan-upload hit: the telemetry is left out and the transcript still uploads\n\n- rule /u,
  );
});

test("a block's error line names the gate's rule, relative path and line, never the match", () => {
  const dir = makeTemporaryDirectory("scan-error-line-");
  const hidden = "assignment hidden by markup or escapes";
  const gate = gateFile(
    dir,
    `${GATE.replace("export function scanLeak", "function credentialLeak")}
export function scanLeak(bytes) {
  const text = Buffer.from(bytes).toString("latin1");
  if (/password = "&#\\w+;/u.test(text)) return { block: "${hidden}", credential: false };
  return credentialLeak(bytes);
}
${FINGERPRINT}`,
  );
  const masked = 'password = "&#x73;FAKEFAKE"';
  fs.mkdirSync(path.join(dir, "out", "case"), { recursive: true });
  fs.writeFileSync(path.join(dir, "out", "case", "result.md"), `# result\n\n${masked}\n`);
  const result = run(dir, path.join(dir, "out"), { SCAN_GATE: gate });
  withheld(result, hidden);
  assert.match(
    result.stdout,
    /^::error::scan-upload: assignment hidden by markup or escapes; nothing is uploaded; hit: rule `assignment hidden by markup or escapes`, path `case\/result\.md`, line 3\n$/mu,
  );
  assert.ok(!result.stdout.includes("FAKEFAKE"), "the matched text is never printed");
  fs.writeFileSync(path.join(dir, "out", "case", "result.md"), `{\n  "review": "${PLANTED}"\n}\n`);
  assert.match(
    run(dir, path.join(dir, "out"), { SCAN_GATE: gate }).stdout,
    /; nothing is uploaded\. Rotate this credential; hit: rule `GitHub token`, path `case\/result\.md`, line 2\n$/u,
  );
});

test("a fingerprint holding % or a line break stays one escaped error line", () => {
  const dir = makeTemporaryDirectory("scan-error-escape-");
  const gate = gateFile(
    dir,
    `${GATE}\nexport const hitFingerprint = () => "- rule \`GitHub token\`, path \`100%\\nx\`, line 1\\n";\n`,
  );
  fs.writeFileSync(path.join(dir, "reply.txt"), `${PLANTED}\n`);
  const result = run(dir, path.join(dir, "reply.txt"), { SCAN_GATE: gate });
  withheld(result, "GitHub token");
  assert.match(result.stdout, /; hit: rule `GitHub token`, path `100%25%0Ax`, line 1\n$/u);
});

test("a fingerprint that is no string still prints one error line and withholds", () => {
  const dir = makeTemporaryDirectory("scan-error-object-");
  const gate = gateFile(dir, `${GATE}\nexport const hitFingerprint = () => ({ line: 1 });\n`);
  fs.writeFileSync(path.join(dir, "reply.txt"), `${PLANTED}\n`);
  const result = run(dir, path.join(dir, "reply.txt"), { SCAN_GATE: gate });
  withheld(result, "GitHub token; nothing is uploaded");
  assert.equal(result.stdout.match(/^::error::/gmu)?.length, 1, result.stderr);
});

test("a hit in a file name is fingerprinted as `a file name`, and a gate with no hitFingerprint writes no summary", () => {
  const dir = makeTemporaryDirectory("scan-name-");
  fs.mkdirSync(path.join(dir, "out"));
  fs.writeFileSync(path.join(dir, "out", `${PLANTED}.txt`), "clean bytes\n");
  const named = run(dir, path.join(dir, "out"), { SCAN_GATE: gateFile(dir) });
  withheld(named, "GitHub token");
  assert.equal(
    named.summary,
    "### scan-upload withheld the upload\n\n- rule `GitHub token`, path `a file name`, line 1\n\n",
  );
  const bare = run(dir, path.join(dir, "out"), {
    SCAN_GATE: gateFile(dir, GATE),
  });
  withheld(bare, "GitHub token");
  assert.equal(bare.summary, "");
  assert.match(
    bare.stdout,
    /^::error::scan-upload: GitHub token; nothing is uploaded\. Rotate this credential\n$/mu,
    "without a fingerprint the error line names no file",
  );
});

const spanLine = (extra = "") =>
  `${JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: HEX32, attributes: [{ key: "digest", value: { stringValue: HEX64 } }] }] }] }] })}${extra}\n`;

test("with SCAN_TELEMETRY=true a trace id is not read as the R2 key pair's 32-hex half", () => {
  const dir = makeTemporaryDirectory("scan-telemetry-");
  const gate = gateFile(dir);
  const file = path.join(dir, "otel.jsonl");
  const logLine = JSON.stringify({
    resourceLogs: [{ logRecords: [{ trace_id: HEX32.toUpperCase(), body: HEX64 }] }],
  });
  fs.writeFileSync(file, `${spanLine()}${logLine}\n${JSON.stringify({ body: spanLine() })}\n`);
  const result = run(dir, file, { SCAN_GATE: gate, SCAN_TELEMETRY: "true" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.outputs, "clean=true\n");
  assert.equal(result.summary, "");
});

test("with SCAN_TELEMETRY=true a 32-hex word that is no trace id, or any other rule, still withholds", () => {
  const dir = makeTemporaryDirectory("scan-telemetry-hit-");
  const env = { SCAN_GATE: gateFile(dir), SCAN_TELEMETRY: "true" };
  const bare = path.join(dir, "bare.jsonl");
  fs.writeFileSync(bare, `{"a": 1}\n${HEX32} ${HEX64}\n`);
  const result = run(dir, bare, env);
  withheld(result, "R2 key pair");
  assert.equal(
    result.summary,
    "### scan-upload withheld the upload\n\n- rule `R2 key pair`, path `bare.jsonl`, line 2\n\n",
  );
  const beside = path.join(dir, "beside.jsonl");
  fs.writeFileSync(beside, spanLine(` ${"f".repeat(32)}`));
  withheld(run(dir, beside, env), "R2 key pair");
  const token = path.join(dir, "token.jsonl");
  fs.writeFileSync(token, `${spanLine()}{"body":"${PLANTED}"}\n`);
  withheld(run(dir, token, env), "GitHub token");
});

test("without SCAN_TELEMETRY=true a trace id beside a 64-hex word withholds", () => {
  const dir = makeTemporaryDirectory("scan-telemetry-off-");
  const gate = gateFile(dir);
  const file = path.join(dir, "execution.json");
  fs.writeFileSync(file, spanLine());
  withheld(run(dir, file, { SCAN_GATE: gate }), "R2 key pair");
  withheld(run(dir, file, { SCAN_GATE: gate, SCAN_TELEMETRY: "1" }), "R2 key pair");
  withheld(run(dir, file, { SCAN_GATE: gate, SCAN_TELEMETRY: "false" }), "R2 key pair");
});

test("scan-upload passes gate-path and hide-trace-ids to scan.cjs, both off by default", () => {
  const action = readAction("scan-upload");
  assert.deepEqual(action.runs.steps[0].env, {
    SCAN_PATHS: `\${{ inputs.path }}`,
    SCAN_GATE: `\${{ inputs.gate-path }}`,
    SCAN_TELEMETRY: `\${{ inputs.hide-trace-ids }}`,
  });
  assert.equal(action.inputs["gate-path"].default, "");
  assert.equal(action.inputs["hide-trace-ids"].default, "false");
});

test("upload-lane-transcript passes gate-path to both scans and hide-trace-ids to the telemetry's alone", () => {
  const action = readAction("upload-lane-transcript");
  const steps = Object.fromEntries(action.runs.steps.map((step) => [step.id, step]));
  assert.equal(steps.scan.env.SCAN_GATE, `\${{ inputs.gate-path }}`);
  assert.equal(steps["scan-otel"].env.SCAN_GATE, `\${{ inputs.gate-path }}`);
  assert.equal(steps["scan-otel"].env.SCAN_TELEMETRY, `\${{ inputs.hide-trace-ids }}`);
  assert.equal("SCAN_TELEMETRY" in steps.scan.env, false);
  assert.equal(action.inputs["gate-path"].default, "");
  assert.equal(action.inputs["hide-trace-ids"].default, "false");
});

test("default scan uses local leak-scan.mjs offline and catches split tokens, HTML-split tokens, R2 pairs, and escaped breaks", () => {
  const { DEFAULT_GATE } = require("../actions/scan-upload/scan.cjs");
  assert.equal(fs.existsSync(DEFAULT_GATE), true);
  assert.equal(path.basename(DEFAULT_GATE), "leak-scan.mjs");

  const dir = makeTemporaryDirectory("scan-local-default-");
  const offlineEnv = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.file:///nonexistent-offline-check/.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
  };

  const cleanFile = path.join(dir, "clean.txt");
  fs.writeFileSync(cleanFile, "a clean evaluation result\n");
  const clean = run(dir, cleanFile, offlineEnv);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(clean.outputs, "clean=true\n");
  assert.equal(clean.stdout, "scan-upload: 1 file(s) clean\n");

  const tokenFile = path.join(dir, "token.txt");
  fs.writeFileSync(tokenFile, `found ${PLANTED}\n`);
  withheld(
    run(dir, tokenFile, offlineEnv),
    "GitHub token; nothing is uploaded\\. Rotate this credential",
  );

  const twoLine = path.join(dir, "two-line.txt");
  fs.writeFileSync(twoLine, `${PLANTED.slice(0, 22)}\n${PLANTED.slice(22)}\n`);
  withheld(
    run(dir, twoLine, offlineEnv),
    "GitHub token; nothing is uploaded\\. Rotate this credential",
  );

  const htmlSplit = path.join(dir, "html-split.html");
  fs.writeFileSync(
    htmlSplit,
    `${PLANTED.slice(0, 4)}<span>${PLANTED.slice(4, 22)}</span><b>${PLANTED.slice(22)}</b>\n`,
  );
  withheld(
    run(dir, htmlSplit, offlineEnv),
    "GitHub token; nothing is uploaded\\. Rotate this credential",
  );

  const r2Pair = path.join(dir, "r2.txt");
  fs.writeFileSync(r2Pair, `keys ${HEX32} ${HEX64}\n`);
  withheld(
    run(dir, r2Pair, offlineEnv),
    "R2 key pair; nothing is uploaded\\. Rotate this credential",
  );

  const escapedBreak = path.join(dir, "escaped.json");
  fs.writeFileSync(escapedBreak, JSON.stringify({ log: `line1\n${PLANTED}` }));
  withheld(
    run(dir, escapedBreak, offlineEnv),
    "GitHub token; nothing is uploaded\\. Rotate this credential",
  );
});

test("a listed path that is absent is skipped, and a listed link is withheld even when it dangles", () => {
  const dir = makeTemporaryDirectory("scan-listed-paths-");
  const gate = gateFile(dir);
  fs.writeFileSync(path.join(dir, "reply.txt"), "a clean reply\n");
  const absent = run(dir, `${path.join(dir, "absent.txt")}\n${path.join(dir, "reply.txt")}`, {
    SCAN_GATE: gate,
  });
  assert.equal(absent.status, 0, absent.stdout + absent.stderr);
  assert.match(absent.stdout, /scan-upload: 1 file\(s\) clean/u);
  fs.symlinkSync("absent.txt", path.join(dir, "dangling"));
  fs.symlinkSync("reply.txt", path.join(dir, "link"));
  withheld(run(dir, path.join(dir, "dangling"), { SCAN_GATE: gate }), "a link");
  withheld(run(dir, path.join(dir, "link"), { SCAN_GATE: gate }), "a link");
});

test("a directory is scanned whole, up to the first file the scan cannot read", () => {
  const dir = makeTemporaryDirectory("scan-directory-");
  const gate = gateFile(dir);
  const tree = path.join(dir, "tree");
  fs.mkdirSync(path.join(tree, "sub"), { recursive: true });
  fs.writeFileSync(path.join(tree, "a.txt"), "one\n");
  fs.writeFileSync(path.join(tree, "sub", "b.txt"), "two\n");
  const clean = run(dir, tree, { SCAN_GATE: gate });
  assert.match(clean.stdout, /scan-upload: 2 file\(s\) clean/u);
  assert.equal(clean.outputs, "clean=true\n");

  withheld(run(dir, `${tree}/*`, { SCAN_GATE: gate }), "a glob or exclude pattern");
  fs.writeFileSync(path.join(tree, "sub", "b.txt"), PLANTED);
  const hit = run(dir, tree, { SCAN_GATE: gate });
  withheld(hit, "GitHub token");
  assert.match(hit.summary, /path `sub\/b\.txt`/u);
  fs.writeFileSync(path.join(tree, "a.gz"), Buffer.from([0x1f, 0x8b, 0]));
  withheld(run(dir, tree, { SCAN_GATE: gate }), "a compressed file");
});

test("a pipe is withheld, and a gate that only warns lets the upload go", () => {
  const dir = makeTemporaryDirectory("scan-warn-");
  const file = path.join(dir, "reply.txt");
  fs.writeFileSync(file, "password=x\n");
  const warns = 'export const scanLeak = () => ({ warn: "assignment" });\n';
  const result = run(dir, file, { SCAN_GATE: gateFile(dir, warns) });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^::warning::scan-upload: a password or secret assignment/mu);

  const pipe = path.join(dir, "pipe");
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
  withheld(run(dir, pipe, { SCAN_GATE: gateFile(dir) }), "a file that is not a regular file");
  withheld(run(dir, file, { SCAN_GATE: gateFile(dir, "export {};\n") }), "no finished scan");
});
