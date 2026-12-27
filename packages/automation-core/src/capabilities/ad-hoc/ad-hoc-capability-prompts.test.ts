import assert from "node:assert/strict";
import test from "node:test";

import {
  AD_HOC_CAPABILITY_UPSTREAM_PROMPTS,
  CAPABILITY_INSTRUCTIONS_CONTEXT_PATH,
  getCapabilityUpstreamPromptFiles,
  listRequiredUpstreamPromptFiles,
  parseUpstreamPromptLock,
  prepareAdHocContext,
  renderCapabilityInstructions,
  UPSTREAM_PROMPT_CATALOG,
  UPSTREAM_PROMPT_LOCK_FILENAME,
  UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION,
  UPSTREAM_PROMPTS_REPOSITORY,
  type UpstreamPromptSnapshot,
  verifyUpstreamPromptSnapshots,
} from "./index.ts";

const TEST_COMMIT_SHA = "f7a6ae5e81802fec5fdbf3697634dbf362eeb69d";
const makeTestDigest = (hexChar: string) => hexChar.repeat(64);

function makeSampleLockAndSnapshots(): {
  readonly rawLock: string;
  readonly snapshots: readonly UpstreamPromptSnapshot[];
} {
  const entries = [
    {
      fileName: "ablate-agent-text.md",
      sourcePath: "tasks/ablate-agent-text/prompt.md",
      content:
        "# Ablate Agent Text\nStep 1: inventory.\nStep 2: prune.\nStep 3: blinded ablation.\n",
      sha256: makeTestDigest("1"),
    },
    {
      fileName: "encode-recurring-mistakes.md",
      sourcePath: "tasks/encode-recurring-mistakes/prompt.md",
      content: "# Encode Recurring Mistakes\nInspect commit history.\n",
      sha256: makeTestDigest("2"),
    },
    {
      fileName: "hillclimb-metric.md",
      sourcePath: "tasks/hillclimb-metric/prompt.md",
      content: "# Hillclimb Metric\nMeasure baseline then iterate.\n",
      sha256: makeTestDigest("3"),
    },
    {
      fileName: "simplify-repository.md",
      sourcePath: "tasks/simplify-repository/prompt.md",
      content: "# Simplify Repository\nRemove needless complexity.\n",
      sha256: makeTestDigest("4"),
    },
    {
      fileName: "vet-benchmark-claim.md",
      sourcePath: "tasks/vet-benchmark-claim/prompt.md",
      content: "# Vet Benchmark Claim\nRun interleaved A/B timings.\n",
      sha256: makeTestDigest("5"),
    },
  ];
  const files: Record<
    string,
    { readonly sourcePath: string; readonly sha256: string; readonly bytes: number }
  > = {};
  const snapshots: UpstreamPromptSnapshot[] = [];
  for (const item of entries) {
    const bytes = Buffer.byteLength(item.content, "utf8");
    files[item.fileName] = {
      sourcePath: item.sourcePath,
      sha256: item.sha256,
      bytes,
    };
    snapshots.push({
      fileName: item.fileName,
      content: item.content,
      sha256: item.sha256,
      bytes,
    });
  }
  const rawLock = JSON.stringify(
    {
      schemaVersion: UPSTREAM_PROMPT_LOCK_SCHEMA_VERSION,
      sourceRepository: UPSTREAM_PROMPTS_REPOSITORY,
      sourceCommit: TEST_COMMIT_SHA,
      files,
    },
    null,
    2,
  );
  return { rawLock, snapshots };
}

test("parseUpstreamPromptLock validates schema, sorting, digests, and rejects traversal, extra keys, and BiDi", () => {
  const { rawLock } = makeSampleLockAndSnapshots();
  const lock = parseUpstreamPromptLock(rawLock);
  assert.equal(lock.schemaVersion, 1);
  assert.equal(lock.sourceRepository, "melodic-software/agent-prompts");
  assert.equal(lock.sourceCommit, TEST_COMMIT_SHA);
  assert.deepEqual(
    Object.keys(lock.files),
    UPSTREAM_PROMPT_CATALOG.map((entry) => entry.fileName),
  );
  assert.deepEqual(listRequiredUpstreamPromptFiles(), Object.keys(lock.files));

  assert.throws(() => parseUpstreamPromptLock(""), /empty/u);
  assert.throws(() => parseUpstreamPromptLock("{bad"), /invalid JSON/u);
  assert.throws(() => parseUpstreamPromptLock(`\u202E${rawLock}`), /BiDi/u);

  const base = JSON.parse(rawLock) as Record<string, unknown>;
  assert.throws(
    () => parseUpstreamPromptLock(JSON.stringify({ ...base, schemaVersion: 2 })),
    /schemaVersion must be 1/u,
  );
  assert.throws(
    () => parseUpstreamPromptLock(JSON.stringify({ ...base, extra: true })),
    /unexpected key/u,
  );
  assert.throws(
    () => parseUpstreamPromptLock(JSON.stringify({ ...base, sourceRepository: "../evil" })),
    /sourceRepository/u,
  );
  assert.throws(
    () => parseUpstreamPromptLock(JSON.stringify({ ...base, sourceCommit: "ABCD".repeat(10) })),
    /40-character lowercase hex SHA/u,
  );
  assert.throws(
    () =>
      parseUpstreamPromptLock(
        JSON.stringify({
          ...base,
          files: {
            "z-file.md": {
              sourcePath: "tasks/z/prompt.md",
              sha256: makeTestDigest("a"),
              bytes: 10,
            },
            "a-file.md": {
              sourcePath: "tasks/a/prompt.md",
              sha256: makeTestDigest("b"),
              bytes: 10,
            },
          },
        }),
      ),
    /sorted lexicographically/u,
  );
  assert.throws(
    () =>
      parseUpstreamPromptLock(
        JSON.stringify({
          ...base,
          files: {
            "../escape.md": {
              sourcePath: "tasks/a/prompt.md",
              sha256: makeTestDigest("a"),
              bytes: 10,
            },
          },
        }),
      ),
    /Invalid upstream prompt lock filename/u,
  );
  assert.throws(
    () =>
      parseUpstreamPromptLock(
        JSON.stringify({
          ...base,
          files: {
            "a.md": {
              sourcePath: "tasks/../secret/prompt.md",
              sha256: makeTestDigest("a"),
              bytes: 10,
            },
          },
        }),
      ),
    /invalid sourcePath/u,
  );
  assert.throws(
    () =>
      parseUpstreamPromptLock(
        JSON.stringify({
          ...base,
          files: {
            "a.md": {
              sourcePath: "tasks/a/prompt.md",
              sha256: "not-hex",
              bytes: 10,
            },
          },
        }),
      ),
    /64-character lowercase hex digest/u,
  );
  assert.throws(
    () =>
      parseUpstreamPromptLock(
        JSON.stringify({
          ...base,
          files: {
            "a.md": {
              sourcePath: "tasks/a/prompt.md",
              sha256: makeTestDigest("a"),
              bytes: 0,
            },
          },
        }),
      ),
    /positive integer/u,
  );
});

test("verifyUpstreamPromptSnapshots fails closed on missing, extra, mismatched, empty, duplicate, and BiDi snapshots", () => {
  const { rawLock, snapshots } = makeSampleLockAndSnapshots();
  const lock = parseUpstreamPromptLock(rawLock);

  assert.deepEqual(verifyUpstreamPromptSnapshots(lock, snapshots, { strictAllFiles: true }), {
    ok: true,
    errors: [],
  });

  const missingOne = verifyUpstreamPromptSnapshots(lock, snapshots.slice(1), {
    strictAllFiles: true,
  });
  assert.equal(missingOne.ok, false);
  assert.match(missingOne.errors.join("; "), /Missing upstream prompt snapshot/u);

  const withExtra = [
    ...snapshots,
    {
      fileName: "unexpected.md",
      content: "# Extra\n",
      sha256: makeTestDigest("f"),
      bytes: 8,
    },
  ];
  assert.equal(
    verifyUpstreamPromptSnapshots(lock, withExtra, {
      strictAllFiles: false,
      requiredFiles: ["simplify-repository.md"],
    }).ok,
    true,
  );
  const strictExtra = verifyUpstreamPromptSnapshots(lock, withExtra, { strictAllFiles: true });
  assert.equal(strictExtra.ok, false);
  assert.match(strictExtra.errors.join("; "), /Unexpected extra prompt snapshot/u);

  const badDigest = snapshots.map((item) =>
    item.fileName === "simplify-repository.md" ? { ...item, sha256: makeTestDigest("e") } : item,
  );
  const digestResult = verifyUpstreamPromptSnapshots(lock, badDigest, { strictAllFiles: true });
  assert.equal(digestResult.ok, false);
  assert.match(digestResult.errors.join("; "), /SHA-256 mismatch/u);

  const badBytes = snapshots.map((item) =>
    item.fileName === "simplify-repository.md" ? { ...item, bytes: item.bytes + 1 } : item,
  );
  const bytesResult = verifyUpstreamPromptSnapshots(lock, badBytes, { strictAllFiles: true });
  assert.equal(bytesResult.ok, false);
  assert.match(bytesResult.errors.join("; "), /Byte-length mismatch/u);

  const emptyContent = snapshots.map((item) =>
    item.fileName === "simplify-repository.md" ? { ...item, content: "   \n" } : item,
  );
  const emptyResult = verifyUpstreamPromptSnapshots(lock, emptyContent, { strictAllFiles: true });
  assert.equal(emptyResult.ok, false);
  assert.match(emptyResult.errors.join("; "), /is empty/u);

  const bidiContent = snapshots.map((item) =>
    item.fileName === "simplify-repository.md"
      ? { ...item, content: `${item.content}\u202E` }
      : item,
  );
  const bidiResult = verifyUpstreamPromptSnapshots(lock, bidiContent, { strictAllFiles: true });
  assert.equal(bidiResult.ok, false);
  assert.match(bidiResult.errors.join("; "), /BiDi/u);

  const firstSnapshot = snapshots[0];
  assert.ok(firstSnapshot);
  const duplicateResult = verifyUpstreamPromptSnapshots(lock, [...snapshots, firstSnapshot], {
    strictAllFiles: true,
  });
  assert.equal(duplicateResult.ok, false);
  assert.match(duplicateResult.errors.join("; "), /Duplicate prompt snapshot/u);
});

test("renderCapabilityInstructions maps capabilities, renders provenance/precedence/cloud bindings, and fails closed", () => {
  const { rawLock, snapshots } = makeSampleLockAndSnapshots();
  const lock = parseUpstreamPromptLock(rawLock);

  assert.equal(UPSTREAM_PROMPT_LOCK_FILENAME, "upstream.lock.json");
  assert.equal(
    CAPABILITY_INSTRUCTIONS_CONTEXT_PATH,
    ".automation-context/capability-instructions.md",
  );
  assert.deepEqual(AD_HOC_CAPABILITY_UPSTREAM_PROMPTS, {
    "doc-ablation": ["ablate-agent-text.md"],
    "perf-hill-climb": ["hillclimb-metric.md", "vet-benchmark-claim.md"],
    "retro-audit": ["encode-recurring-mistakes.md"],
    "simplify-code": ["simplify-repository.md"],
  });

  for (const unmapped of ["tidy-code", "scan-architecture", "custom"] as const) {
    assert.deepEqual(getCapabilityUpstreamPromptFiles(unmapped), []);
    assert.equal(
      renderCapabilityInstructions({ capability: unmapped, mode: "readonly", lock, snapshots }),
      null,
    );
  }

  const docAblation = renderCapabilityInstructions({
    capability: "doc-ablation",
    mode: "readonly",
    lock,
    snapshots,
  });
  assert.ok(docAblation !== null);
  assert.match(docAblation, /Source repository: `melodic-software\/agent-prompts`/u);
  assert.match(docAblation, new RegExp(`Source commit: \`${TEST_COMMIT_SHA}\``, "u"));
  assert.match(docAblation, /`tasks\/ablate-agent-text\/prompt\.md`/u);
  assert.match(docAblation, /`OUTPUT_MODE`: `read-only`/u);
  assert.match(docAblation, /`ad-hoc\.md` rules .* ALWAYS supersede/u);
  assert.match(docAblation, /Steps 1 and 2/u);
  assert.match(docAblation, /Step 3 blinded multi-replicate ablation/u);
  assert.match(docAblation, /# Ablate Agent Text/u);

  const perfHillClimb = renderCapabilityInstructions({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    lock,
    snapshots,
  });
  assert.ok(perfHillClimb !== null);
  assert.match(perfHillClimb, /`OUTPUT_MODE`: `apply`/u);
  assert.match(perfHillClimb, /`>= 10%` median improvement/u);
  assert.match(perfHillClimb, /`>= 3` sigma separation/u);
  assert.match(perfHillClimb, /`>= 5` samples/u);
  assert.match(perfHillClimb, /`max_open_prs = 1`/u);
  assert.match(perfHillClimb, /# Hillclimb Metric/u);
  assert.match(perfHillClimb, /# Vet Benchmark Claim/u);

  const retroAudit = renderCapabilityInstructions({
    capability: "retro-audit",
    mode: "pr",
    lock,
    snapshots,
  });
  assert.ok(retroAudit !== null);
  assert.match(retroAudit, /`OUTPUT_MODE`: `apply`/u);
  assert.match(retroAudit, /# Encode Recurring Mistakes/u);

  const simplifyCode = renderCapabilityInstructions({
    capability: "simplify-code",
    mode: "readonly",
    lock,
    snapshots,
  });
  assert.ok(simplifyCode !== null);
  assert.match(simplifyCode, /# Simplify Repository/u);

  const tampered = snapshots.map((item) =>
    item.fileName === "vet-benchmark-claim.md" ? { ...item, sha256: makeTestDigest("0") } : item,
  );
  assert.throws(
    () =>
      renderCapabilityInstructions({
        capability: "perf-hill-climb",
        mode: "draft-pr",
        lock,
        snapshots: tampered,
      }),
    /SHA-256 mismatch/u,
  );

  const contextDecision = prepareAdHocContext({
    eventName: "workflow_dispatch",
    capability: "simplify-code",
    mode: "readonly",
    headSha: "a".repeat(40),
    repository: "melodic-software/ci-workflows",
    runId: "123",
  });
  assert.equal(contextDecision.context?.capability_instructions_file, "");
  assert.equal(contextDecision.context?.upstream_prompts_sha, "");
});
