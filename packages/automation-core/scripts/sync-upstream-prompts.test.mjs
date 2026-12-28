import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AD_HOC_CAPABILITY_UPSTREAM_PROMPTS,
  MAX_UPSTREAM_PROMPT_BYTES,
  parseUpstreamPromptLock,
  renderCapabilityInstructions,
  UPSTREAM_PROMPT_CATALOG,
  UPSTREAM_PROMPT_LOCK_FILENAME,
  UPSTREAM_PROMPTS_REPOSITORY,
} from "../src/capabilities/ad-hoc/index.ts";
import {
  checkUpstreamPrompts,
  DEFAULT_UPSTREAM_PROMPTS_DIR,
  main,
  syncUpstreamPromptsFromDir,
  syncUpstreamPromptsFromRemote,
} from "./sync-upstream-prompts.mjs";

const TEST_SHA = "1234567890abcdef1234567890abcdef12345678";

function createFakeSourceRepo(baseDir, { withGit = false, crlf = false } = {}) {
  const sourceDir = join(baseDir, "agent-prompts");
  const eol = crlf ? "\r\n" : "\n";
  for (const entry of UPSTREAM_PROMPT_CATALOG) {
    const filePath = join(sourceDir, entry.sourcePath);
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(
      filePath,
      `# ${entry.fileName}${eol}${eol}Canonical body for ${entry.sourcePath}.${eol}`,
      "utf8",
    );
  }
  let gitSha = "";
  if (withGit) {
    execFileSync("git", ["init", "-q"], { cwd: sourceDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: sourceDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: sourceDir });
    execFileSync("git", ["add", "."], { cwd: sourceDir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "seed prompts"], {
      cwd: sourceDir,
    });
    gitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: sourceDir,
      encoding: "utf8",
    }).trim();
  }
  return { sourceDir, gitSha };
}

test("committed upstream prompts pass offline checkUpstreamPrompts and CLI --check", async () => {
  const checked = checkUpstreamPrompts({ targetDir: DEFAULT_UPSTREAM_PROMPTS_DIR });
  assert.equal(checked.ok, true, checked.errors.join("\n"));
  assert.equal(checked.lock?.sourceRepository, UPSTREAM_PROMPTS_REPOSITORY);
  assert.equal(Object.keys(checked.lock?.files ?? {}).length, UPSTREAM_PROMPT_CATALOG.length);

  const exitCode = await main(["--check", "--target-dir", DEFAULT_UPSTREAM_PROMPTS_DIR]);
  assert.equal(exitCode, 0);
});

function extractDeclaredParameters(files, snapshotByName) {
  const declared = new Map();
  for (const fileName of files ?? []) {
    const content = snapshotByName.get(fileName)?.content ?? "";
    const paramsSection = content.match(/## Parameters\n([\s\S]*?)(?:\n## |\n---|$)/u)?.[1] ?? "";
    for (const m of paramsSection.matchAll(/^-\s+`([A-Z][A-Z0-9_]+)`:\s*(.+)$/gmu)) {
      declared.set(m[1], m[2].trim());
    }
  }
  return declared;
}

test("committed snapshots declare every bound parameter, bind HARNESS_OVERLAY iff declared, and bind all placeholder params", () => {
  const lock = parseUpstreamPromptLock(
    readFileSync(join(DEFAULT_UPSTREAM_PROMPTS_DIR, UPSTREAM_PROMPT_LOCK_FILENAME), "utf8"),
  );
  const snapshots = Object.keys(lock.files).map((fileName) => {
    const raw = readFileSync(join(DEFAULT_UPSTREAM_PROMPTS_DIR, fileName));
    return {
      fileName,
      content: raw.toString("utf8"),
      sha256: createHash("sha256").update(raw).digest("hex"),
      bytes: raw.byteLength,
    };
  });
  const snapshotByName = new Map(snapshots.map((item) => [item.fileName, item]));

  for (const [capability, files] of Object.entries(AD_HOC_CAPABILITY_UPSTREAM_PROMPTS)) {
    const declaredParams = extractDeclaredParameters(files, snapshotByName);
    const rendered = renderCapabilityInstructions({
      capability,
      mode: "readonly",
      lock,
      snapshots,
    });
    assert.ok(rendered !== null);
    const bindingsSection =
      rendered.match(/## Parameter Bindings\n([\s\S]*?)\n## Envelope Precedence/u)?.[1] ?? "";
    assert.match(
      bindingsSection,
      /These bound values replace the defaults in every `## Parameters` section below\./u,
    );
    const boundParams = new Set();
    for (const m of bindingsSection.matchAll(/^-\s+`([A-Z][A-Z0-9_]+)`/gmu)) {
      boundParams.add(m[1]);
      assert.ok(
        declaredParams.has(m[1]),
        `${capability} binds undeclared parameter ${m[1]} (declared: ${[...declaredParams.keys()].join(", ")})`,
      );
    }
    assert.equal(
      boundParams.has("HARNESS_OVERLAY"),
      declaredParams.has("HARNESS_OVERLAY"),
      `${capability} HARNESS_OVERLAY binding mismatch`,
    );
    for (const [paramName, paramSpec] of declaredParams.entries()) {
      if (/<[^>]+>/u.test(paramSpec.split("(")[0] ?? "")) {
        assert.ok(
          boundParams.has(paramName),
          `${capability} leaves placeholder parameter ${paramName} unbound (${paramSpec})`,
        );
      }
    }
  }
});

test("syncUpstreamPromptsFromDir reads committed git blobs, ignores dirty edits, verifies --commit, rejects committed symlinks, and replaces target symlinks safely", (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "sync-upstream-dir-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const { sourceDir, gitSha } = createFakeSourceRepo(workDir, { withGit: true, crlf: true });
  const targetDir = join(workDir, "target");
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, "stale-old.md"), "# stale\n", "utf8");

  const sentinelFile = join(workDir, "outside-sentinel.txt");
  writeFileSync(sentinelFile, "DO_NOT_OVERWRITE", "utf8");
  symlinkSync(sentinelFile, join(targetDir, "ablate-agent-text.md"));

  const dirtySourcePath = join(sourceDir, UPSTREAM_PROMPT_CATALOG[0].sourcePath);
  writeFileSync(dirtySourcePath, "# UNCOMMITTED DIRTY EDIT\n", "utf8");

  const synced = syncUpstreamPromptsFromDir({ sourceDir, targetDir });
  assert.equal(synced.count, UPSTREAM_PROMPT_CATALOG.length);
  assert.equal(synced.lock.sourceCommit, gitSha);
  assert.equal(readFileSync(sentinelFile, "utf8"), "DO_NOT_OVERWRITE");
  assert.equal(lstatSync(join(targetDir, "ablate-agent-text.md")).isSymbolicLink(), false);
  assert.doesNotMatch(
    readFileSync(join(targetDir, "ablate-agent-text.md"), "utf8"),
    /UNCOMMITTED DIRTY EDIT/u,
  );

  const verified = checkUpstreamPrompts({ targetDir });
  assert.equal(verified.ok, true, verified.errors.join("\n"));
  assert.equal(
    readFileSync(join(targetDir, "ablate-agent-text.md"), "utf8").includes("\r\n"),
    false,
  );

  const exactCommitSynced = syncUpstreamPromptsFromDir({ sourceDir, commit: gitSha, targetDir });
  assert.equal(exactCommitSynced.lock.sourceCommit, gitSha);

  assert.throws(
    () => syncUpstreamPromptsFromDir({ sourceDir, commit: TEST_SHA, targetDir }),
    /Command failed|did not resolve/u,
  );

  const unsafeTargetDir = join(workDir, "unsafe-target");
  const keepSubdir = join(unsafeTargetDir, "unrelated-dir");
  mkdirSync(keepSubdir, { recursive: true });
  writeFileSync(join(keepSubdir, "keep.txt"), "PRESERVE", "utf8");
  assert.throws(
    () => syncUpstreamPromptsFromDir({ sourceDir, targetDir: unsafeTargetDir }),
    /Refusing to prune unexpected non-prompt entry/u,
  );
  assert.equal(readFileSync(join(keepSubdir, "keep.txt"), "utf8"), "PRESERVE");

  unlinkSync(dirtySourcePath);
  symlinkSync(sentinelFile, dirtySourcePath);
  execFileSync("git", ["add", "."], { cwd: sourceDir });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "commit symlink"], {
    cwd: sourceDir,
  });
  assert.throws(() => syncUpstreamPromptsFromDir({ sourceDir, targetDir }), /Refusing symlink/u);
});

test("syncUpstreamPromptsFromRemote validates Content-Type, enforces streaming byte cap, and fails closed on HTTP error", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "sync-upstream-remote-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const targetDir = join(workDir, "target");

  const requestedUrls = [];
  const synced = await syncUpstreamPromptsFromRemote({
    commit: TEST_SHA,
    targetDir,
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/plain; charset=utf-8" }),
        text: async () => `# Remote Prompt\r\nFrom ${url}\r\n`,
      };
    },
  });
  assert.equal(synced.count, UPSTREAM_PROMPT_CATALOG.length);
  assert.equal(requestedUrls.length, UPSTREAM_PROMPT_CATALOG.length);
  assert.equal(
    requestedUrls[0],
    `https://raw.githubusercontent.com/${UPSTREAM_PROMPTS_REPOSITORY}/${TEST_SHA}/${UPSTREAM_PROMPT_CATALOG[0].sourcePath}`,
  );
  assert.equal(checkUpstreamPrompts({ targetDir }).ok, true);

  await assert.rejects(
    syncUpstreamPromptsFromRemote({
      commit: TEST_SHA,
      targetDir,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        text: async () => "<html>blocked</html>",
      }),
    }),
    /disallowed Content-Type/u,
  );

  let chunksEmitted = 0;
  let cancelled = false;
  await assert.rejects(
    syncUpstreamPromptsFromRemote({
      commit: TEST_SHA,
      targetDir,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/markdown" }),
        body: new ReadableStream({
          pull(controller) {
            chunksEmitted += 1;
            controller.enqueue(new Uint8Array(40_960).fill(65));
            if (chunksEmitted >= 10) controller.close();
          },
          cancel() {
            cancelled = true;
          },
        }),
      }),
    }),
    new RegExp(`exceeds ${MAX_UPSTREAM_PROMPT_BYTES}-byte limit`, "u"),
  );
  assert.equal(cancelled, true);
  assert.ok(chunksEmitted <= 5, `expected bounded stream cancel, emitted ${chunksEmitted} chunks`);

  await assert.rejects(
    syncUpstreamPromptsFromRemote({
      commit: TEST_SHA,
      targetDir,
      fetchImpl: async () => ({ ok: false, status: 404, text: async () => "Not Found" }),
    }),
    /HTTP 404/u,
  );
});

test("checkUpstreamPrompts detects tampering, missing/extra files, BiDi, exact catalog mismatch, and CLI errors", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "sync-upstream-tamper-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const copyDir = (label) => {
    const dir = join(workDir, label);
    cpSync(DEFAULT_UPSTREAM_PROMPTS_DIR, dir, { recursive: true });
    return dir;
  };

  const tamperedContentDir = copyDir("tampered-content");
  const targetMd = join(tamperedContentDir, "simplify-repository.md");
  writeFileSync(targetMd, `${readFileSync(targetMd, "utf8")}\n<!-- tampered -->\n`, "utf8");
  assert.match(
    checkUpstreamPrompts({ targetDir: tamperedContentDir }).errors.join("; "),
    /SHA-256 mismatch/u,
  );
  assert.equal(await main(["--check", "--target-dir", tamperedContentDir]), 1);

  const missingFileDir = copyDir("missing-file");
  unlinkSync(join(missingFileDir, "vet-benchmark-claim.md"));
  assert.match(
    checkUpstreamPrompts({ targetDir: missingFileDir }).errors.join("; "),
    /Missing upstream prompt snapshot/u,
  );

  const extraMdDir = copyDir("extra-md");
  writeFileSync(join(extraMdDir, "extra-unpinned.md"), "# unpinned\n", "utf8");
  assert.match(
    checkUpstreamPrompts({ targetDir: extraMdDir }).errors.join("; "),
    /Unexpected extra prompt snapshot/u,
  );

  const extraPinnedDir = copyDir("extra-pinned");
  const extraBody = "# Rogue pinned prompt\n";
  writeFileSync(join(extraPinnedDir, "zz-rogue.md"), extraBody, "utf8");
  const extraLockPath = join(extraPinnedDir, UPSTREAM_PROMPT_LOCK_FILENAME);
  const extraLockJson = JSON.parse(readFileSync(extraLockPath, "utf8"));
  extraLockJson.files["zz-rogue.md"] = {
    sourcePath: "tasks/zz-rogue/prompt.md",
    sha256: createHash("sha256").update(extraBody).digest("hex"),
    bytes: Buffer.byteLength(extraBody, "utf8"),
  };
  writeFileSync(extraLockPath, `${JSON.stringify(extraLockJson, null, 2)}\n`, "utf8");
  const extraPinnedResult = checkUpstreamPrompts({ targetDir: extraPinnedDir });
  assert.equal(extraPinnedResult.ok, false);
  assert.match(extraPinnedResult.errors.join("; "), /not declared in UPSTREAM_PROMPT_CATALOG/u);

  const extraOtherDir = copyDir("extra-other");
  writeFileSync(join(extraOtherDir, "stray.txt"), "hello\n", "utf8");
  assert.match(
    checkUpstreamPrompts({ targetDir: extraOtherDir }).errors.join("; "),
    /Unexpected non-prompt entry/u,
  );

  const bidiDir = copyDir("bidi");
  const bidiFile = join(bidiDir, "ablate-agent-text.md");
  writeFileSync(bidiFile, `${readFileSync(bidiFile, "utf8")}\u202E`, "utf8");
  assert.match(checkUpstreamPrompts({ targetDir: bidiDir }).errors.join("; "), /BiDi/u);

  const tamperedLockDir = copyDir("tampered-lock");
  const lockPath = join(tamperedLockDir, UPSTREAM_PROMPT_LOCK_FILENAME);
  const lockJson = JSON.parse(readFileSync(lockPath, "utf8"));
  lockJson.files["simplify-repository.md"].sourcePath = "tasks/other/prompt.md";
  writeFileSync(lockPath, `${JSON.stringify(lockJson, null, 2)}\n`, "utf8");
  assert.match(
    checkUpstreamPrompts({ targetDir: tamperedLockDir }).errors.join("; "),
    /sourcePath mismatch/u,
  );

  await assert.rejects(main([]), /Specify one of --check/u);
  await assert.rejects(main(["--check", "--source-dir", workDir]), /--check cannot be combined/u);
  await assert.rejects(
    main(["--commit", "not-a-sha", "--target-dir", join(workDir, "bad-sha")]),
    /40-character lowercase hex SHA/u,
  );
});
