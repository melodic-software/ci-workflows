import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type AgentInvocation,
  SecurityGuardError,
} from "#shared/kernel/index.ts";
import {
  assertNoOwnedConfigKeys,
  assertSafeSyncOutPath,
  buildSandboxCommand,
  createExecutionPipeline,
  parseSealPublicKey,
  sealLanePayload,
  startLocalOtlpReceiver,
  unsealLanePayload,
} from "./index.ts";

test("X25519+HKDF-SHA256+AES-256-GCM sealing round-trips plaintext and parses SPKI PEM/base64", () => {
  const keypair = crypto.generateKeyPairSync("x25519");
  const spkiPem = keypair.publicKey
    .export({ format: "pem", type: "spki" })
    .toString();
  const spkiBase64 = keypair.publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");

  assert.equal(parseSealPublicKey(spkiPem).asymmetricKeyType, "x25519");
  assert.equal(parseSealPublicKey(spkiBase64).asymmetricKeyType, "x25519");
  assert.throws(
    () => parseSealPublicKey("not-a-valid-key"),
    SecurityGuardError,
  );

  const sealed = sealLanePayload("sensitive-transcript-line\n", spkiPem);
  assert.equal(sealed.algorithm, "X25519-HKDF-SHA256-AES-256-GCM");
  const plaintext = unsealLanePayload(sealed, keypair.privateKey).toString(
    "utf8",
  );
  assert.equal(plaintext, "sensitive-transcript-line\n");
});

test("withTranscriptSealing and startLocalOtlpReceiver seal scrubbed artifacts and deliver OTLP payloads", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-seal-otlp-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });
  const keypair = crypto.generateKeyPairSync("x25519");
  const receiver = await startLocalOtlpReceiver();

  try {
    const pipeline = createExecutionPipeline({
      processExecutor: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          num_turns: 1,
          result: "clean output with token secret-seal-1234",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      }),
    });

    const invocation: AgentInvocation = {
      promptPath: "",
      workingDir: tempRoot,
      stage: "exploration",
      model: "claude-opus-4-6",
      maxTurns: 5,
      allowedTools: ["read"],
      sandbox: {
        workspaceDir: tempRoot,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "external",
      },
      traceparent: "00-12121212121212121212121212121212-3434343434343434-01",
      credential: {
        provider: "env",
        authMode: "oauth-secret",
        envVar: "CLAUDE_CODE_OAUTH_TOKEN",
        secretName: "CLAUDE_CODE_OAUTH_TOKEN",
        value: "secret-seal-1234",
      },
    };

    const report = await pipeline.run({
      runId: "gh-run-200",
      stage: "exploration",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation,
      outputDir,
      promptText: "Explore safely",
      sealPublicKey: keypair.publicKey
        .export({ format: "pem", type: "spki" })
        .toString(),
      otlpEndpoint: receiver.url,
      allowInsecureLocalHttp: true,
    });

    assert.ok(report.outcome.sealedTranscriptPath);
    assert.ok(report.outcome.sealedOtelPath);
    assert.ok(report.outcome.otelFile);
    assert.ok(report.outcome.runResultPath);
    const writtenRunResult = JSON.parse(
      fs.readFileSync(report.outcome.runResultPath, "utf8"),
    );
    assert.equal(writtenRunResult.artifacts.otelPath, report.outcome.otelFile);
    assert.equal(
      writtenRunResult.artifacts.sealedTranscriptPath,
      report.outcome.sealedTranscriptPath,
    );
    assert.equal(
      writtenRunResult.artifacts.sealedOtelPath,
      report.outcome.sealedOtelPath,
    );
    const otelLine = JSON.parse(
      fs.readFileSync(report.outcome.otelFile, "utf8").trim(),
    );
    const span = otelLine.resourceSpans[0].scopeSpans[0].spans[0];
    assert.ok(
      BigInt(span.endTimeUnixNano) > BigInt(span.startTimeUnixNano),
      "endTimeUnixNano must exceed startTimeUnixNano after execution",
    );
    const durAttr = span.attributes.find(
      (a: { key: string }) => a.key === "automation.duration_ms",
    );
    const maxTurnsAttr = span.attributes.find(
      (a: { key: string }) => a.key === "automation.max_turns",
    );
    assert.ok(durAttr, "expected automation.duration_ms attribute");
    assert.equal(maxTurnsAttr?.value?.intValue, "5");
    const sealedEnvelope = JSON.parse(
      fs.readFileSync(report.outcome.sealedTranscriptPath, "utf8"),
    );
    const decryptedTranscript = unsealLanePayload(
      sealedEnvelope,
      keypair.privateKey,
    ).toString("utf8");
    assert.equal(decryptedTranscript.includes("secret-seal-1234"), false);
    assert.match(decryptedTranscript, /\[REDACTED\]/u);
    assert.equal(receiver.payloads.length, 1);
  } finally {
    await receiver.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("security guards block path traversal, symlink escapes, and owned config keys; bwrap protects .git/hooks", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-sec-"));
  const baseDir = path.join(tempRoot, "base");
  const outsideDir = path.join(tempRoot, "outside");
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(path.join(baseDir, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(baseDir, ".git", "config"), "[core]\n", "utf8");

  try {
    assert.throws(
      () => assertSafeSyncOutPath(baseDir, "../outside/evil.json"),
      SecurityGuardError,
    );
    fs.symlinkSync(outsideDir, path.join(baseDir, "escape-link"));
    assert.throws(
      () =>
        assertSafeSyncOutPath(
          baseDir,
          path.join(baseDir, "escape-link", "evil.json"),
        ),
      SecurityGuardError,
    );
    assert.throws(
      () =>
        assertNoOwnedConfigKeys({ strictMcpConfig: false }, [
          "strictMcpConfig",
        ]),
      SecurityGuardError,
    );

    const bwrapSpec = buildSandboxCommand({
      command: "claude",
      args: ["-p"],
      sandbox: {
        workspaceDir: baseDir,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "bwrap",
      },
    });
    assert.equal(bwrapSpec.command, "bwrap");
    assert.ok(bwrapSpec.args.includes("--unshare-net"));
    assert.ok(bwrapSpec.args.includes(path.join(baseDir, ".git", "hooks")));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
