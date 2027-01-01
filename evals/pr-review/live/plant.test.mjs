import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { applyEdit, plantFault, withTree } from "./plant.mjs";
import { runGit } from "./stage.mjs";

const TREE = "c".repeat(40);

test("a text that is absent or there twice is refused", () => {
  const edit = { path: "a.js", find: "80", replace: "100" };
  assert.equal(applyEdit("max = 80;", edit), "max = 100;");
  assert.throws(() => applyEdit("max = 8;", edit), /a\.js holds the text to replace 0 times/u);
  assert.throws(() => applyEdit("80 80", edit), /2 times/u);
});

test("a new tree keeps each other line of the commit and drops the signature that it breaks", () => {
  const head = `parent ${"b".repeat(40)}\nauthor A <a> 1 +0000\ncommitter A <a> 2 +0000`;
  const signed = `tree ${"a".repeat(40)}\n${head}\ngpgsig -----BEGIN-----\n x\n -----END-----\n\ntree fix\n`;
  assert.equal(withTree(signed, TREE), `tree ${TREE}\n${head}\n\ntree fix\n`);
});

test("the planted commit differs from the original only in the edited file", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "live-plant-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = async (...args) => (await runGit(args, { cwd })).toString().trim();
  const write = (name, text) => fs.writeFileSync(path.join(cwd, name), text, { mode: 0o755 });
  await git("init", "--quiet");
  write("limit.sh", "max=80\n# Größe\n");
  write("other.sh", "true\n");
  await git("add", "--all");
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  await git(...author, "commit", "--quiet", "--message", "feat: limit");
  const headSha = await git("rev-parse", "HEAD");

  const planted = await plantFault(runGit, {
    cwd,
    headSha,
    edits: [
      { path: "limit.sh", find: "max=80", replace: "max=100" },
      { path: "limit.sh", find: "Größe", replace: "Länge" },
    ],
    scratchDir: path.join(cwd, ".git"),
  });

  assert.notEqual(planted, headSha);
  assert.equal(await git("show", `${planted}:limit.sh`), "max=100\n# Länge");
  assert.equal(
    await git("diff", "--raw", "--no-abbrev", headSha, planted).then((text) =>
      text.replace(/[0-9a-f]{40}/gu, ""),
    ),
    ":100755 100755   M\tlimit.sh",
  );
  const format = "--format=%an %ae %at %cn %ce %ct %P %B";
  assert.equal(
    await git("log", "-1", format, planted),
    await git("log", "-1", format, headSha),
  );
  assert.equal(await git("status", "--porcelain"), "");
});
