import assert from "node:assert/strict";
import test from "node:test";

import {
  AD_HOC_CAPABILITY_UPSTREAM_PROMPTS,
  CAPABILITY_INSTRUCTIONS_CONTEXT_PATH,
  getCapabilityUpstreamPromptFiles,
  listRequiredUpstreamPromptFiles,
  MAX_UPSTREAM_PROMPT_BYTES,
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
  assert.equal(MAX_UPSTREAM_PROMPT_BYTES, 131_072);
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

test("verifyUpstreamPromptSnapshots enforces repository/catalog parity and fails closed on tampering, extras, and BiDi", () => {
  const { rawLock, snapshots } = makeSampleLockAndSnapshots();
  const lock = parseUpstreamPromptLock(rawLock);

  assert.deepEqual(verifyUpstreamPromptSnapshots(lock, snapshots, { strictAllFiles: true }), {
    ok: true,
    errors: [],
  });

  const wrongRepoLock = parseUpstreamPromptLock(
    JSON.stringify({ ...JSON.parse(rawLock), sourceRepository: "evil-org/agent-prompts" }),
  );
  const wrongRepoResult = verifyUpstreamPromptSnapshots(wrongRepoLock, snapshots, {
    requiredFiles: ["simplify-repository.md"],
  });
  assert.equal(wrongRepoResult.ok, false);
  assert.match(wrongRepoResult.errors.join("; "), /sourceRepository must equal/u);

  const wrongSourcePathObj = JSON.parse(rawLock) as {
    files: Record<string, { sourcePath: string; sha256: string; bytes: number }>;
  };
  const simplifyEntry = wrongSourcePathObj.files["simplify-repository.md"];
  assert.ok(simplifyEntry);
  simplifyEntry.sourcePath = "tasks/tampered/prompt.md";
  const wrongSourcePathLock = parseUpstreamPromptLock(JSON.stringify(wrongSourcePathObj));
  const wrongPathResult = verifyUpstreamPromptSnapshots(wrongSourcePathLock, snapshots, {
    requiredFiles: ["simplify-repository.md"],
  });
  assert.equal(wrongPathResult.ok, false);
  assert.match(wrongPathResult.errors.join("; "), /sourcePath mismatch/u);

  const extraCatalogObj = JSON.parse(rawLock) as {
    files: Record<string, { sourcePath: string; sha256: string; bytes: number }>;
  };
  extraCatalogObj.files["zz-extra.md"] = {
    sourcePath: "tasks/zz-extra/prompt.md",
    sha256: makeTestDigest("9"),
    bytes: 10,
  };
  const extraCatalogLock = parseUpstreamPromptLock(JSON.stringify(extraCatalogObj));
  const extraCatalogResult = verifyUpstreamPromptSnapshots(
    extraCatalogLock,
    [
      ...snapshots,
      { fileName: "zz-extra.md", content: "# Extra\n  ", sha256: makeTestDigest("9"), bytes: 10 },
    ],
    { strictAllFiles: true },
  );
  assert.equal(extraCatalogResult.ok, false);
  assert.match(extraCatalogResult.errors.join("; "), /not declared in UPSTREAM_PROMPT_CATALOG/u);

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
  assert.match(
    verifyUpstreamPromptSnapshots(lock, badDigest, { strictAllFiles: true }).errors.join("; "),
    /SHA-256 mismatch/u,
  );

  const badBytes = snapshots.map((item) =>
    item.fileName === "simplify-repository.md" ? { ...item, bytes: item.bytes + 1 } : item,
  );
  assert.match(
    verifyUpstreamPromptSnapshots(lock, badBytes, { strictAllFiles: true }).errors.join("; "),
    /Byte-length mismatch/u,
  );

  const emptyContent = snapshots.map((item) =>
    item.fileName === "simplify-repository.md" ? { ...item, content: "   \n" } : item,
  );
  assert.match(
    verifyUpstreamPromptSnapshots(lock, emptyContent, { strictAllFiles: true }).errors.join("; "),
    /is empty/u,
  );

  const bidiContent = snapshots.map((item) =>
    item.fileName === "simplify-repository.md"
      ? { ...item, content: `${item.content}\u202E` }
      : item,
  );
  assert.match(
    verifyUpstreamPromptSnapshots(lock, bidiContent, { strictAllFiles: true }).errors.join("; "),
    /BiDi/u,
  );

  const firstSnapshot = snapshots[0];
  assert.ok(firstSnapshot);
  assert.match(
    verifyUpstreamPromptSnapshots(lock, [...snapshots, firstSnapshot], {
      strictAllFiles: true,
    }).errors.join("; "),
    /Duplicate prompt snapshot/u,
  );
});

test("renderCapabilityInstructions binds per-capability modes, cloud execution rules, and fails closed", () => {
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
  assert.match(docAblation, /## Parameter Bindings/u);
  assert.match(
    docAblation,
    /These bound values replace the defaults in every `## Parameters` section below\./u,
  );
  assert.match(docAblation, /`OUTPUT_MODE`: `read-only`/u);
  assert.match(docAblation, /`HARNESS_OVERLAY`: `none`/u);
  assert.match(docAblation, /`\.lefthook\.yml`/u);
  assert.match(docAblation, /`ad-hoc\.md` rules .* ALWAYS supersede/u);
  assert.match(docAblation, /Steps 1 and 2/u);
  assert.match(docAblation, /Step 3 blinded multi-replicate ablation/u);
  assert.match(docAblation, /# Ablate Agent Text/u);

  const perfReadonly = renderCapabilityInstructions({
    capability: "perf-hill-climb",
    mode: "readonly",
    lock,
    snapshots,
  });
  assert.ok(perfReadonly !== null);
  assert.match(perfReadonly, /`OUTPUT_MODE`: `plan-only`/u);
  assert.match(perfReadonly, /`HARNESS_OVERLAY`: `none`/u);

  const perfDraft = renderCapabilityInstructions({
    capability: "perf-hill-climb",
    mode: "draft-pr",
    lock,
    snapshots,
  });
  assert.ok(perfDraft !== null);
  assert.match(perfDraft, /`OUTPUT_MODE`: `apply`/u);
  assert.match(perfDraft, /`HARNESS_OVERLAY`: `none`/u);
  assert.match(perfDraft, /`>= 10%` median improvement/u);
  assert.match(perfDraft, /`>= 3` sigma separation/u);
  assert.match(perfDraft, /`>= 5` samples/u);
  assert.match(perfDraft, /`max_open_prs = 1`/u);
  assert.match(perfDraft, /decisions\.tsv/u);
  assert.match(perfDraft, /# Hillclimb Metric/u);
  assert.match(perfDraft, /# Vet Benchmark Claim/u);

  const retroReadonly = renderCapabilityInstructions({
    capability: "retro-audit",
    mode: "readonly",
    lock,
    snapshots,
  });
  assert.ok(retroReadonly !== null);
  assert.match(retroReadonly, /## Parameter Bindings/u);
  assert.match(retroReadonly, /`OUTPUT_MODE`: `read-only`/u);
  assert.doesNotMatch(retroReadonly, /`HARNESS_OVERLAY`/u);
  assert.match(retroReadonly, /fetch-depth: 1/u);
  assert.match(retroReadonly, /# Encode Recurring Mistakes/u);

  const retroPr = renderCapabilityInstructions({
    capability: "retro-audit",
    mode: "pr",
    lock,
    snapshots,
  });
  assert.ok(retroPr !== null);
  assert.match(retroPr, /`OUTPUT_MODE`: `apply`/u);

  const simplifyReadonly = renderCapabilityInstructions({
    capability: "simplify-code",
    mode: "readonly",
    lock,
    snapshots,
  });
  assert.ok(simplifyReadonly !== null);
  assert.match(simplifyReadonly, /`DELIVERY_MODE`: `read-only`/u);
  assert.match(simplifyReadonly, /`HARNESS_OVERLAY`: `none`/u);
  assert.match(simplifyReadonly, /NEVER create separate git worktrees/u);
  assert.match(simplifyReadonly, /NEVER run `git push`/u);
  assert.match(simplifyReadonly, /# Simplify Repository/u);

  const simplifyPr = renderCapabilityInstructions({
    capability: "simplify-code",
    mode: "pr",
    lock,
    snapshots,
  });
  assert.ok(simplifyPr !== null);
  assert.match(simplifyPr, /`DELIVERY_MODE`: `ask-before-commit`/u);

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
