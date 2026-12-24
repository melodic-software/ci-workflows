import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { createGhClient } from "./gh-client.mjs";

const GH_STUB = `#!/bin/sh
echo "$2" >> "$STUB_DIR/downloads"
[ -e "$STUB_DIR/offline" ] && exit 1
printf '%s' "$2"
`;
const UNZIP_STUB = `#!/bin/sh
[ "$3" = missing ] && exit 11
printf '%s of ' "$3"
cat "$2"
`;

function createStubbedClient(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gh-client-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "gh"), GH_STUB, { mode: 0o755 });
  writeFileSync(path.join(dir, "unzip"), UNZIP_STUB, { mode: 0o755 });
  const gh = createGhClient({
    env: { ...process.env, STUB_DIR: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { gh, dir };
}

test("each read returns its own member of its own artifact", (t) => {
  const { gh } = createStubbedClient(t);
  assert.equal(gh.readArtifactFile("o/r", 1, "a"), "a of repos/o/r/actions/artifacts/1/zip");
  assert.equal(gh.readArtifactFile("o/r", 1, "b"), "b of repos/o/r/actions/artifacts/1/zip");
  assert.equal(gh.fetchArtifactFile("o/r", 2, "a"), "a of repos/o/r/actions/artifacts/2/zip");
  assert.equal(gh.fetchArtifactFile("o/x", 2, "a"), "a of repos/o/x/actions/artifacts/2/zip");
  assert.equal(gh.fetchArtifactFile("o/x", 2, "missing"), "");
});

test("a failed download is tried again for the next member", (t) => {
  const { gh, dir } = createStubbedClient(t);
  const offline = path.join(dir, "offline");
  writeFileSync(offline, "");
  assert.equal(gh.readArtifactFile("o/r", 1, "a"), "");
  assert.throws(() => gh.fetchArtifactFile("o/r", 1, "a"), { status: 1 });
  rmSync(offline);
  assert.equal(gh.readArtifactFile("o/r", 1, "b"), "b of repos/o/r/actions/artifacts/1/zip");
});

test("two members of one artifact need one download", (t) => {
  const { gh, dir } = createStubbedClient(t);
  gh.readArtifactFile("o/r", 1, "a");
  gh.readArtifactFile("o/r", 1, "b");
  const downloads = readFileSync(path.join(dir, "downloads"), "utf8");
  assert.equal(downloads, "repos/o/r/actions/artifacts/1/zip\n");
});
