import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveLycheeConfig } from "./resolve.ts";

test("resolveLycheeConfig layers default lychee.toml over standards and runs named configs alone", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-lychee-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const absent = resolveLycheeConfig("lychee.toml", dir);
  assert.equal(absent.standards, true);
  assert.equal(absent.file, "");
  assert.match(absent.notice ?? "", /canonical one alone/u);

  fs.writeFileSync(path.join(dir, "lychee.toml"), "");
  assert.deepEqual(resolveLycheeConfig("lychee.toml", dir), {
    standards: true,
    file: "lychee.toml",
  });

  assert.deepEqual(resolveLycheeConfig("custom.toml", dir), {
    standards: false,
    file: "custom.toml",
  });

  assert.throws(() => resolveLycheeConfig("", dir), /empty/u);
});
