import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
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
    execFileSync("git", ["commit", "-q", "-m", "seed prompts"], { cwd: sourceDir });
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

test("syncUpstreamPromptsFromDir normalizes CRLF, resolves git HEAD, and removes stale files", (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "sync-upstream-dir-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const { sourceDir, gitSha } = createFakeSourceRepo(workDir, { withGit: true, crlf: true });
  const targetDir = join(workDir, "target");
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, "stale-old.md"), "# stale\n", "utf8");

  const synced = syncUpstreamPromptsFromDir({ sourceDir, targetDir });
  assert.equal(synced.count, UPSTREAM_PROMPT_CATALOG.length);
  assert.equal(synced.lock.sourceCommit, gitSha);

  const verified = checkUpstreamPrompts({ targetDir });
  assert.equal(verified.ok, true, verified.errors.join("\n"));

  const firstContent = readFileSync(join(targetDir, "ablate-agent-text.md"), "utf8");
  assert.equal(firstContent.includes("\r\n"), false);

  const overrideSynced = syncUpstreamPromptsFromDir({
    sourceDir,
    commit: TEST_SHA,
    targetDir,
  });
  assert.equal(overrideSynced.lock.sourceCommit, TEST_SHA);
});

test("syncUpstreamPromptsFromRemote fetches pinned commit URLs and fails closed on HTTP error", async (t) => {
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
  const verified = checkUpstreamPrompts({ targetDir });
  assert.equal(verified.ok, true, verified.errors.join("\n"));

  await assert.rejects(
    syncUpstreamPromptsFromRemote({
      commit: TEST_SHA,
      targetDir,
      fetchImpl: async () => ({ ok: false, status: 404, text: async () => "Not Found" }),
    }),
    /HTTP 404/u,
  );
});

test("checkUpstreamPrompts detects tampering, missing files, extra files, BiDi, and lockfile drift", async (t) => {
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
  const contentResult = checkUpstreamPrompts({ targetDir: tamperedContentDir });
  assert.equal(contentResult.ok, false);
  assert.match(contentResult.errors.join("; "), /SHA-256 mismatch/u);
  assert.equal(await main(["--check", "--target-dir", tamperedContentDir]), 1);

  const missingFileDir = copyDir("missing-file");
  unlinkSync(join(missingFileDir, "vet-benchmark-claim.md"));
  const missingResult = checkUpstreamPrompts({ targetDir: missingFileDir });
  assert.equal(missingResult.ok, false);
  assert.match(missingResult.errors.join("; "), /Missing upstream prompt snapshot/u);

  const extraMdDir = copyDir("extra-md");
  writeFileSync(join(extraMdDir, "extra-unpinned.md"), "# unpinned\n", "utf8");
  const extraMdResult = checkUpstreamPrompts({ targetDir: extraMdDir });
  assert.equal(extraMdResult.ok, false);
  assert.match(extraMdResult.errors.join("; "), /Unexpected extra prompt snapshot/u);

  const extraOtherDir = copyDir("extra-other");
  writeFileSync(join(extraOtherDir, "stray.txt"), "hello\n", "utf8");
  const extraOtherResult = checkUpstreamPrompts({ targetDir: extraOtherDir });
  assert.equal(extraOtherResult.ok, false);
  assert.match(extraOtherResult.errors.join("; "), /Unexpected non-prompt entry/u);

  const bidiDir = copyDir("bidi");
  const bidiFile = join(bidiDir, "ablate-agent-text.md");
  writeFileSync(bidiFile, `${readFileSync(bidiFile, "utf8")}\u202E`, "utf8");
  const bidiResult = checkUpstreamPrompts({ targetDir: bidiDir });
  assert.equal(bidiResult.ok, false);
  assert.match(bidiResult.errors.join("; "), /BiDi/u);

  const tamperedLockDir = copyDir("tampered-lock");
  const lockPath = join(tamperedLockDir, UPSTREAM_PROMPT_LOCK_FILENAME);
  const lockJson = JSON.parse(readFileSync(lockPath, "utf8"));
  lockJson.files["simplify-repository.md"].sourcePath = "tasks/other/prompt.md";
  writeFileSync(lockPath, `${JSON.stringify(lockJson, null, 2)}\n`, "utf8");
  const lockResult = checkUpstreamPrompts({ targetDir: tamperedLockDir });
  assert.equal(lockResult.ok, false);
  assert.match(lockResult.errors.join("; "), /sourcePath mismatch/u);

  await assert.rejects(main([]), /Specify one of --check/u);
  await assert.rejects(main(["--check", "--source-dir", workDir]), /--check cannot be combined/u);
  await assert.rejects(
    main(["--commit", "not-a-sha", "--target-dir", join(workDir, "bad-sha")]),
    /40-character lowercase hex SHA/u,
  );
});
