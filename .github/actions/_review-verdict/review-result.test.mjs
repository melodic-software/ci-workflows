import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import {
  REVIEW_STATUS_CONTEXT,
  REVIEW_STATUS_TEXT,
  REVIEW_STATUS_WRITER,
} from "#automation-core/code-hosting";

import { readCommitReview } from "./review-result.mjs";

const SHA = "a".repeat(40);
const status = (description, created_at) => ({
  context: REVIEW_STATUS_CONTEXT,
  creator: { login: REVIEW_STATUS_WRITER },
  description,
  created_at,
  target_url: "https://github.com/acme/app/actions/runs/77",
});
const read = (answer) => readCommitReview({ get: answer, repository: "acme/app", sha: SHA });

test("a refusal older than 7 days is found behind 100 newer statuses", async () => {
  const refusal = status(
    "NOT reviewed: AI review is down until 2026-12-02T08:00:00Z.",
    "2026-12-01T08:00:00Z",
  );
  const label = status("Waits for a person: label needs-human", "2026-12-28T08:00:00Z");
  const statuses = [...Array(100).fill(label), refusal];
  const { isReadable, result } = await read(async (route) => {
    const { pathname, searchParams } = new URL(route, "https://api.example.invalid");
    assert.equal(pathname, `/repos/acme/app/commits/${SHA}/statuses`);
    const page = Number(searchParams.get("page"));
    return statuses.slice((page - 1) * 100, page * 100);
  });
  assert.equal(isReadable, true);
  assert.deepEqual(result, {
    outcome: "waiting",
    resetsAt: "2026-12-02T08:00:00Z",
    releaseOffered: false,
    runId: 77,
    writtenAt: "2026-12-01T08:00:00Z",
  });
});

test("a commit without a review has no result", async () => {
  assert.deepEqual(await read(async () => []), { isReadable: true, result: undefined });
});

for (const status of [403, 404]) {
  test(`HTTP ${status} is told apart from a commit without a review`, async () => {
    const refused = async () => {
      throw Object.assign(new Error("refused"), { status });
    };
    assert.deepEqual(await read(refused), { isReadable: false, result: undefined });
  });
}

test("the command line prints the result of a commit for programs in other languages", (t) => {
  const bin = mkdtempSync(path.join(os.tmpdir(), "review-result-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const pages = [[status("Review outcome: fail", "2026-12-28T08:00:00Z")], []];
  writeFileSync(
    path.join(bin, "gh"),
    `#!/bin/sh\n[ "$*" = "api repos/acme/app/commits/${SHA}/statuses --paginate --slurp" ] && echo '${JSON.stringify(pages)}'\n`,
    { mode: 0o755 },
  );
  const output = execFileSync(
    process.execPath,
    [path.join(import.meta.dirname, "review-result.mjs"), "acme/app", SHA],
    { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
  );
  assert.equal(JSON.parse(output).outcome, "fail");
});

test("another failure is not hidden", async () => {
  const broken = async () => {
    throw Object.assign(new Error("HTTP 502"), { status: 502 });
  };
  await assert.rejects(read(broken), /HTTP 502/u);
  assert.ok(Object.values(REVIEW_STATUS_TEXT).every((text) => text.length <= 140));
});
