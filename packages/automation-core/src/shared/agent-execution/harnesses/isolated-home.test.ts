import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createIsolatedHomeLayout } from "./isolated-home.ts";

test("cleanup deletes the read-only folders that an agent left in its home", () => {
  const layout = createIsolatedHomeLayout();
  const module = path.join(layout.homeDir, "go/pkg/mod/example.test@v1.0.0");
  fs.mkdirSync(module, { recursive: true });
  fs.writeFileSync(path.join(module, "go.mod"), "module example.test\n", { mode: 0o444 });
  fs.chmodSync(module, 0o555);

  layout.cleanup();

  assert.equal(fs.existsSync(layout.rootDir), false);
});

test("cleanup leaves the target of a link alone", () => {
  const layout = createIsolatedHomeLayout();
  const outside = createIsolatedHomeLayout();
  fs.chmodSync(outside.homeDir, 0o555);
  fs.symlinkSync(outside.homeDir, path.join(layout.homeDir, "link"));

  layout.cleanup();

  assert.equal(fs.statSync(outside.homeDir).mode & 0o777, 0o555);
  outside.cleanup();
});

test("a folder that cannot be deleted is one warning, and the files of the run are gone", (t) => {
  const layout = createIsolatedHomeLayout();
  const settings = layout.writeFile("home/settings.json", "{}");
  const outside = createIsolatedHomeLayout();
  const kept = outside.writeFile("settings.json", "{}");
  layout.writeFile("moved/settings.json", "{}");
  fs.rmSync(path.join(layout.rootDir, "moved"), { recursive: true });
  fs.symlinkSync(outside.rootDir, path.join(layout.rootDir, "moved"));
  const forged = path.join(layout.homeDir, "a\n::error::forged");
  fs.mkdirSync(forged);
  const removeFile = fs.rmSync;
  const refused = t.mock.method(fs, "rmSync", (target: string, options: fs.RmOptions) => {
    if (options.recursive !== true) return removeFile(target, options);
    throw Object.assign(new Error(`EACCES: permission denied, rmdir '${forged}'`), {
      code: "EACCES",
    });
  });
  const written = t.mock.method(process.stderr, "write", () => true);

  assert.doesNotThrow(() => layout.cleanup());

  const lines = written.mock.calls.map((call) => String(call.arguments[0])).join("");
  written.mock.restore();
  assert.match(
    lines,
    /^::warning [^\n]*EACCES[^\n]* 1 files with settings[^\n]*credentials[^\n]*\n$/u,
  );
  assert.equal(fs.existsSync(settings), false);
  assert.equal(fs.existsSync(kept), true);
  refused.mock.restore();
  layout.cleanup();
  outside.cleanup();
  assert.equal(fs.existsSync(layout.rootDir), false);
});

test("a folder whose mode cannot be changed does not stop the deletion of the others", (t) => {
  const layout = createIsolatedHomeLayout();
  const change = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (target: string, mode: number) => {
    if (target === layout.homeDir) throw new Error("EPERM");
    change(target, mode);
  });

  layout.cleanup();

  assert.equal(fs.existsSync(layout.rootDir), false);
});
