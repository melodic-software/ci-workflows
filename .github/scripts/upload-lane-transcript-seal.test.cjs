"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTION = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "../actions/upload-lane-transcript/action.yml"),
    "utf8",
  ),
);
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const MARKER = "plaintext-marker-7f3c";
const TRANSCRIPT = JSON.stringify([
  { type: "assistant", message: { content: [{ type: "text", text: MARKER }] } },
]);
const JOB = "code-review-key-2";

function generate() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const keyId = crypto
    .createHash("sha256")
    .update(raw)
    .digest("hex")
    .slice(0, 16);
  return {
    keyId,
    raw,
    privateKey,
    line: `x25519 ${keyId} ${raw.toString("base64")}`,
  };
}

function open(
  recipient,
  record,
  runId = "42",
  jobId = JOB,
  payload = "transcript.json.gz",
) {
  const header = record.subarray(0, 53);
  const epk = header.subarray(9, 41);
  const bound = Buffer.from(`lane-output/v1\0${payload}\0${runId}\0${jobId}`);
  const shared = crypto.diffieHellman({
    privateKey: recipient.privateKey,
    publicKey: crypto.createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, epk]),
      format: "der",
      type: "spki",
    }),
  });
  const key = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      shared,
      Buffer.concat([epk, recipient.raw]),
      Buffer.concat([bound, Buffer.from([0]), header]),
      32,
    ),
  );
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    header.subarray(41),
  );
  decipher.setAAD(Buffer.concat([header, bound]));
  decipher.setAuthTag(record.subarray(record.length - 16));
  return zlib
    .gunzipSync(
      Buffer.concat([
        decipher.update(record.subarray(53, record.length - 16)),
        decipher.final(),
      ]),
    )
    .toString("utf8");
}

function workspace() {
  const dir = makeTemporaryDirectory("lane-transcript-");
  const file = path.join(dir, "execution.json");
  fs.writeFileSync(file, TRANSCRIPT);
  return { dir, file };
}

function run(dir, { key, file = "", jobId = JOB }) {
  const output = path.join(dir, "github-output");
  fs.writeFileSync(output, "");
  const result = spawnSync(
    process.execPath,
    [
      path.join(
        __dirname,
        "../actions/upload-lane-transcript/seal-transcript.cjs",
      ),
    ],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: dir,
        GITHUB_RUN_ID: "42",
        PUBLIC_KEY: key,
        EXECUTION_FILE: file,
        JOB_ID: jobId,
      },
      encoding: "utf8",
    },
  );
  return { ...result, output: fs.readFileSync(output, "utf8") };
}

const sealedPath = (result) => result.output.trim().replace(/^file=/u, "");
const nothingSealed = (dir) =>
  assert.equal(fs.existsSync(path.join(dir, "lane-transcript")), false);

test("a transcript seals to the public key and opens, gunzipped, to the same bytes", () => {
  const { dir, file } = workspace();
  const recipient = generate();
  const result = run(dir, { key: recipient.line, file });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sealedFile = sealedPath(result);
  assert.equal(
    sealedFile,
    path.join(dir, "lane-transcript", JOB, "transcript.json.gz.sealed"),
  );
  const sealed = fs.readFileSync(sealedFile);
  assert.equal(sealed[0], 1, "the record's version");
  assert.equal(sealed.subarray(1, 9).toString("hex"), recipient.keyId);
  assert.equal(sealed.includes(Buffer.from(MARKER)), false);
  assert.equal(open(recipient, sealed), TRANSCRIPT);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(MARKER, "u"));
});

test("the record opens only for its own key, run and job", () => {
  const { dir, file } = workspace();
  const recipient = generate();
  const sealed = fs.readFileSync(
    sealedPath(run(dir, { key: recipient.line, file })),
  );
  assert.throws(() => open(recipient, sealed, "43"));
  assert.throws(() => open(recipient, sealed, "42", "code-review-key-3"));
  assert.throws(() => open(generate(), sealed));
});

test("an empty key passes with a notice and seals nothing", () => {
  const { dir, file } = workspace();
  for (const key of ["", "  "]) {
    const result = run(dir, { key, file });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^::notice::upload-lane-transcript: /mu);
    assert.equal(result.output, "");
    nothingSealed(dir);
  }
});

test("a malformed key fails the step and seals nothing, even with no transcript", () => {
  const { dir, file } = workspace();
  const [, id, key] = generate().line.split(" ");
  const otherId = id.replace(/^./u, id[0] === "0" ? "1" : "0");
  for (const [bad, source] of [
    ["x25519 0000000000000000 REPLACE_WITH_PUBLIC_KEY", file],
    [`x25519 ${otherId} ${key}`, file],
    ["-----BEGIN PUBLIC KEY-----", ""],
  ]) {
    const result = run(dir, { key: bad, file: source });
    assert.equal(result.status, 1, bad);
    assert.match(result.stdout, /^::error::upload-lane-transcript: /mu, bad);
    assert.equal(result.output, "", bad);
    assert.equal(result.stdout.includes(key), false, "the key is not printed");
    nothingSealed(dir);
  }
});

test("a missing, empty or linked transcript seals nothing; a bad job id fails", () => {
  const { dir, file } = workspace();
  const { line } = generate();
  const empty = path.join(dir, "empty.json");
  const linked = path.join(dir, "linked.json");
  fs.writeFileSync(empty, "");
  fs.symlinkSync(file, linked);
  for (const source of ["", path.join(dir, "absent.json"), empty, linked]) {
    const result = run(dir, { key: line, file: source });
    assert.equal(result.status, 0, source);
    assert.equal(result.output, "", source);
  }
  nothingSealed(dir);
  for (const jobId of ["", "1st", "has space", "a.b"]) {
    const result = run(dir, { key: line, file, jobId });
    assert.equal(result.status, 1, jobId);
    nothingSealed(dir);
  }
});

test("the step conditions skip the scan on an empty key and seal only after a clean scan of the staged file", () => {
  const [stage, scan, seal] = ACTION.runs.steps;
  assert.deepEqual([stage.id, scan.id, seal.id], ["stage", "scan", "seal"]);
  assert.match(stage.run, /seal-transcript\.cjs" stage$/u);
  assert.equal(stage.if, "inputs.public-key != ''");
  assert.match(scan.run, /\/\.\.\/scan-upload\/scan\.cjs"$/u);
  assert.equal(scan.env.SCAN_PATHS, `\${{ steps.stage.outputs.file }}`);
  assert.equal(scan.if, "inputs.public-key != ''");
  assert.equal(
    seal.if,
    "inputs.public-key == '' || steps.scan.outputs.clean == 'true'",
  );
  assert.equal(seal.env.EXECUTION_FILE, scan.env.SCAN_PATHS);
  assert.equal(ACTION.inputs["transcript-format"].default, "json");
});

function stage(dir, { file, format, jobId = JOB }) {
  const output = path.join(dir, "stage-output");
  fs.writeFileSync(output, "");
  const result = spawnSync(
    process.execPath,
    [
      path.join(
        __dirname,
        "../actions/upload-lane-transcript/seal-transcript.cjs",
      ),
      "stage",
    ],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: dir,
        EXECUTION_FILE: file,
        TRANSCRIPT_FORMAT: format,
        JOB_ID: jobId,
      },
      encoding: "utf8",
    },
  );
  return {
    ...result,
    file: fs
      .readFileSync(output, "utf8")
      .trim()
      .replace(/^file=/u, ""),
  };
}

test("a json transcript is scanned and sealed as given", () => {
  const { dir, file } = workspace();
  const staged = stage(dir, { file, format: "json" });
  assert.equal(staged.status, 0, staged.stdout + staged.stderr);
  assert.equal(staged.file, file);
});

test("a stream-json transcript is staged as the JSON array of its messages, which seals and opens to that array", () => {
  const dir = makeTemporaryDirectory("lane-transcript-jsonl-");
  const file = path.join(dir, "transcript.jsonl");
  const init = { type: "system", subtype: "init", model: "claude-opus-5-5" };
  const reply = {
    type: "assistant",
    message: { content: [{ type: "text", text: MARKER }] },
  };
  const result = { type: "result", subtype: "success", num_turns: 2 };
  fs.writeFileSync(
    file,
    `${JSON.stringify(init)}\r\nnot json\n${JSON.stringify(reply)}\n[1]\n\n${JSON.stringify(result)}\n`,
  );
  const staged = stage(dir, { file, format: "jsonl" });
  assert.equal(staged.status, 0, staged.stdout + staged.stderr);
  assert.notEqual(staged.file, file);
  assert.equal(fs.statSync(staged.file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(staged.file, "utf8")), [
    init,
    reply,
    result,
  ]);
  const recipient = generate();
  const sealed = run(dir, { key: recipient.line, file: staged.file });
  assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
  assert.deepEqual(
    JSON.parse(open(recipient, fs.readFileSync(sealedPath(sealed)))),
    [init, reply, result],
  );
  assert.doesNotMatch(staged.stdout + staged.stderr, new RegExp(MARKER, "u"));
});

test("a missing stream-json transcript stages nothing; a bad format or job id fails", () => {
  const { dir, file } = workspace();
  const missing = stage(dir, {
    file: path.join(dir, "absent.jsonl"),
    format: "jsonl",
  });
  assert.equal(missing.status, 0);
  assert.equal(missing.file, "");
  for (const options of [
    { file, format: "yaml" },
    { file, format: "jsonl", jobId: "has space" },
  ]) {
    const failed = stage(dir, options);
    assert.equal(failed.status, 1, JSON.stringify(options));
    assert.match(failed.stdout, /^::error::upload-lane-transcript: /mu);
    assert.equal(failed.file, "");
  }
});

test("the upload keeps only the sealed files, for 7 days, named by job and attempt", () => {
  const upload = ACTION.runs.steps.at(-1);
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(upload.if, "steps.seal.outputs.file != ''");
  assert.equal(
    upload.with.name,
    `lane-transcript-\${{ inputs.job-id }}-\${{ github.run_attempt }}`,
  );
  assert.deepEqual(upload.with.path.trim().split("\n"), [
    `\${{ steps.seal.outputs.file }}`,
    `\${{ steps.seal-otel.outputs.file }}`,
  ]);
  assert.equal(upload.with["retention-days"], 7);
  assert.equal(upload.with.overwrite, false);
});

const OTEL_MARKER = "otel-plaintext-marker-91ab";
const OTEL = `${JSON.stringify({ event: OTEL_MARKER })}\n`;
const OTEL_ENTRY = "otel.jsonl.gz.sealed";

function runTelemetry(dir, { key, file, jobId = JOB }) {
  const output = path.join(dir, "github-output");
  fs.writeFileSync(output, "");
  const result = spawnSync(
    process.execPath,
    [
      path.join(
        __dirname,
        "../actions/upload-lane-transcript/seal-transcript.cjs",
      ),
      "telemetry",
    ],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: dir,
        GITHUB_RUN_ID: "42",
        PUBLIC_KEY: key,
        OTEL_FILE: file,
        JOB_ID: jobId,
      },
      encoding: "utf8",
    },
  );
  return { ...result, output: fs.readFileSync(output, "utf8") };
}

function sealedLeg() {
  const { dir, file } = workspace();
  const recipient = generate();
  const transcript = sealedPath(run(dir, { key: recipient.line, file }));
  const otel = path.join(dir, "otel.jsonl");
  fs.writeFileSync(otel, OTEL);
  return { dir, recipient, transcript, otel };
}

test("telemetry seals beside the transcript and opens only under its own name, run and job", () => {
  const { dir, recipient, transcript, otel } = sealedLeg();
  const before = fs.readFileSync(transcript);
  const result = runTelemetry(dir, { key: recipient.line, file: otel });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sealedFile = sealedPath(result);
  assert.equal(path.dirname(sealedFile), path.dirname(transcript));
  assert.equal(path.basename(sealedFile), OTEL_ENTRY);
  const sealed = fs.readFileSync(sealedFile);
  assert.equal(sealed.includes(Buffer.from(OTEL_MARKER)), false);
  assert.equal(open(recipient, sealed, "42", JOB, "otel.jsonl.gz"), OTEL);
  assert.throws(
    () => open(recipient, sealed),
    "not under the transcript's name",
  );
  assert.throws(() => open(recipient, sealed, "43", JOB, "otel.jsonl.gz"));
  assert.throws(() =>
    open(recipient, sealed, "42", "code-review-key-3", "otel.jsonl.gz"),
  );
  assert.deepEqual(fs.readFileSync(transcript), before);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    new RegExp(OTEL_MARKER, "u"),
  );
});

test("a missing, empty or linked telemetry file seals nothing and passes", () => {
  const { dir, recipient, transcript, otel } = sealedLeg();
  const empty = path.join(dir, "empty.jsonl");
  const linked = path.join(dir, "linked.jsonl");
  fs.writeFileSync(empty, "");
  fs.symlinkSync(otel, linked);
  for (const file of ["", path.join(dir, "absent.jsonl"), empty, linked]) {
    const result = runTelemetry(dir, { key: recipient.line, file });
    assert.equal(result.status, 0, file);
    assert.equal(result.output, "", file);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(transcript)), [
    "transcript.json.gz.sealed",
  ]);
});

test("a telemetry seal that cannot finish warns, passes and leaves the transcript alone", () => {
  const { dir, recipient, transcript, otel } = sealedLeg();
  const before = fs.readFileSync(transcript);
  for (const options of [
    { key: "-----BEGIN PUBLIC KEY-----", file: otel },
    { key: recipient.line, file: otel, jobId: "has space" },
  ]) {
    const result = runTelemetry(dir, options);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^::warning::upload-lane-transcript: /mu);
    assert.equal(result.output, "");
    assert.doesNotMatch(result.stdout, new RegExp(OTEL_MARKER, "u"));
  }
  assert.deepEqual(fs.readFileSync(transcript), before);
  assert.equal(
    fs.existsSync(path.join(path.dirname(transcript), OTEL_ENTRY)),
    false,
  );
});

test("an unexpected failure names only the error type in each mode", () => {
  const { dir, file } = workspace();
  const key = generate().line;
  fs.writeFileSync(path.join(dir, "lane-transcript"), "");
  fs.writeFileSync(path.join(dir, "lane-transcript-staged"), "");
  const sealed = run(dir, { key, file });
  assert.equal(sealed.status, 1);
  assert.equal(
    sealed.stdout,
    "::error::upload-lane-transcript: the transcript could not be sealed (Error)\n",
  );
  const staged = stage(dir, { file, format: "jsonl" });
  assert.equal(staged.status, 1);
  assert.equal(
    staged.stdout,
    "::error::upload-lane-transcript: the transcript could not be staged (Error)\n",
  );
  const telemetry = runTelemetry(dir, { key, file });
  assert.equal(telemetry.status, 0);
  assert.equal(
    telemetry.stdout,
    "::warning::upload-lane-transcript: the telemetry is left out: it could not be sealed (Error)\n",
  );
});

test("telemetry that would push the artifact past the puller's size limit is left out", () => {
  const {
    sealTelemetry,
  } = require("../actions/upload-lane-transcript/seal-transcript.cjs");
  const { dir, recipient, transcript, otel } = sealedLeg();
  const output = path.join(dir, "github-output");
  fs.writeFileSync(output, "");
  const env = {
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: dir,
    GITHUB_RUN_ID: "42",
    PUBLIC_KEY: recipient.line,
    OTEL_FILE: otel,
    JOB_ID: JOB,
  };
  const entry = path.join(path.dirname(transcript), OTEL_ENTRY);
  const transcriptBytes = fs.statSync(transcript).size;
  sealTelemetry(env, transcriptBytes);
  assert.equal(fs.existsSync(entry), false, "over the limit");
  assert.equal(fs.readFileSync(output, "utf8"), "");
  sealTelemetry(env, transcriptBytes + 1024);
  assert.equal(fs.existsSync(entry), true, "under the limit");
});

test("telemetry steps run only after the transcript sealed, and neither can fail the action", () => {
  const steps = Object.fromEntries(ACTION.runs.steps.map((s) => [s.id, s]));
  const scan = steps["scan-otel"];
  const seal = steps["seal-otel"];
  assert.equal(
    scan.if,
    "inputs.otel-file != '' && steps.seal.outputs.file != ''",
  );
  assert.equal(scan.env.SCAN_PATHS, `\${{ inputs.otel-file }}`);
  assert.match(scan.run, /\/\.\.\/scan-upload\/scan\.cjs"$/u);
  assert.equal(seal.if, "steps.scan-otel.outputs.clean == 'true'");
  assert.match(seal.run, /seal-transcript\.cjs" telemetry$/u);
  assert.equal(scan["continue-on-error"], true);
  assert.equal(seal["continue-on-error"], true);
  const order = ACTION.runs.steps.map((s) => s.id);
  assert.ok(order.indexOf("seal") < order.indexOf("scan-otel"));
  assert.equal(ACTION.inputs["otel-file"].required, false);
  assert.equal(ACTION.inputs["otel-file"].default, "");
});

const PLANTED = ["gh", "p_", "FAKE".repeat(9)].join("");
const LEFT_OUT = "the telemetry is left out and the transcript still uploads";

async function scanHit(extraEnv, gate) {
  const { main } = require("../actions/scan-upload/scan.cjs");
  const dir = makeTemporaryDirectory("scan-otel-");
  const standIn = path.join(dir, "gate.mjs");
  fs.writeFileSync(
    standIn,
    'export const scanLeak = (bytes) => (Buffer.from(bytes).includes("FAKE".repeat(9)) ? { block: "GitHub token", credential: true } : {});\n',
  );
  const file = path.join(dir, "otel.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({ note: PLANTED })}\n`);
  const output = path.join(dir, "github-output");
  fs.writeFileSync(output, "");
  const write = process.stdout.write;
  let printed = "";
  process.stdout.write = (chunk) => {
    printed += chunk;
    return true;
  };
  try {
    const code = await main(
      { SCAN_PATHS: file, GITHUB_OUTPUT: output, ...extraEnv },
      gate ?? standIn,
    );
    return { code, printed, outputs: fs.readFileSync(output, "utf8") };
  } finally {
    process.stdout.write = write;
  }
}

const telemetryScanEnv = () => {
  const { SCAN_PATHS: _paths, ...env } = ACTION.runs.steps.find(
    (s) => s.id === "scan-otel",
  ).env;
  return env;
};

test("a telemetry scan hit says the transcript still uploads, and to rotate the credential", async () => {
  const { code, printed, outputs } = await scanHit(telemetryScanEnv());
  assert.equal(code, 1);
  assert.equal(outputs, "", "no clean output, so the telemetry is not sealed");
  assert.equal(
    printed,
    `::error::scan-upload: GitHub token; ${LEFT_OUT}. Rotate this credential\n`,
  );
  assert.equal(printed.includes("nothing is uploaded"), false);
  assert.equal(printed.includes(PLANTED), false);
});

test("a telemetry scan that cannot finish says the transcript still uploads", async () => {
  const { code, printed, outputs } = await scanHit(
    telemetryScanEnv(),
    path.join(makeTemporaryDirectory("scan-otel-absent-"), "absent.mjs"),
  );
  assert.equal(code, 1);
  assert.equal(outputs, "");
  assert.match(
    printed,
    new RegExp(
      `^::error::scan-upload: no finished scan \\(\\w+\\); ${LEFT_OUT}\\n$`,
      "u",
    ),
  );
  assert.equal(printed.includes("nothing is uploaded"), false);
});

test("every other scan keeps the default message", async () => {
  const hit = await scanHit({});
  assert.equal(
    hit.printed,
    "::error::scan-upload: GitHub token; nothing is uploaded. Rotate this credential\n",
  );
  const unfinished = await scanHit(
    {},
    path.join(makeTemporaryDirectory("scan-default-absent-"), "absent.mjs"),
  );
  assert.match(
    unfinished.printed,
    /^::error::scan-upload: no finished scan \(\w+\); nothing is uploaded\n$/u,
  );
  const transcriptScan = ACTION.runs.steps.find((s) => s.id === "scan");
  assert.equal("SCAN_WITHHOLDS" in transcriptScan.env, false);
  const scanUpload = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/scan-upload/action.yml"),
      "utf8",
    ),
  );
  assert.equal("SCAN_WITHHOLDS" in scanUpload.runs.steps[0].env, false);
});
