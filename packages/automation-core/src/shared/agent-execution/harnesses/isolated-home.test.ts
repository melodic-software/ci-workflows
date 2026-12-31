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

test("a folder that cannot be deleted is a warning, so the result of the run is kept", (t) => {
  const layout = createIsolatedHomeLayout();
  const refused = t.mock.method(fs, "rmSync", () => {
    throw new Error("EACCES");
  });
  const written = t.mock.method(process.stderr, "write", () => true);

  assert.doesNotThrow(() => layout.cleanup());

  assert.match(String(written.mock.calls[0]?.arguments[0]), /^::warning .*EACCES/u);
  written.mock.restore();
  refused.mock.restore();
  layout.cleanup();
  assert.equal(fs.existsSync(layout.rootDir), false);
});
