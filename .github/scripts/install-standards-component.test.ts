import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import { installStandardsComponent } from "./install-standards-component.ts";
import temporaryDirectories from "./temporary-directories.cjs";

const { makeTemporaryDirectory } = temporaryDirectories;

function withNpm(
  script: string,
  body: (fixture: { standardsRoot: string; callsFile: string }) => void,
): void {
  const root = makeTemporaryDirectory("install-component-");
  const component = path.join(root, "components", "some-policy");
  fs.mkdirSync(component, { recursive: true });
  fs.writeFileSync(path.join(component, "check.mjs"), "");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/bash\n${script}\n`, {
    mode: 0o755,
  });
  const inherited = process.env.PATH;
  process.env.PATH = `${bin}:${inherited ?? ""}`;
  try {
    body({ standardsRoot: root, callsFile: path.join(root, "calls") });
  } finally {
    process.env.PATH = inherited;
  }
}

const target = { component: "some-policy", entry: "check.mjs" };

test("npm installs the component without running its scripts, and retries a failed download", () => {
  withNpm(
    `echo "$@" >"$(dirname "$0")/../calls"`,
    ({ standardsRoot, callsFile }) => {
      assert.deepEqual(
        installStandardsComponent({ ...target, standardsRoot }),
        {},
      );
      const directory = path.join(standardsRoot, "components", "some-policy");
      assert.equal(
        fs.readFileSync(callsFile, "utf8"),
        `ci --omit=dev --ignore-scripts --no-audit --no-fund --fetch-retries=8 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=60000 --prefix ${directory}\n`,
      );
    },
  );
});

test("a failed or endless npm run is reported with the component and the cause", () => {
  withNpm("echo registry is down >&2; exit 1", ({ standardsRoot }) => {
    assert.equal(
      installStandardsComponent({ ...target, standardsRoot }).problem,
      "npm ci failed in standards components/some-policy: registry is down",
    );
  });
  withNpm("sleep 60", ({ standardsRoot }) => {
    const started = Date.now();
    assert.match(
      installStandardsComponent({
        ...target,
        standardsRoot,
        timeoutSeconds: 0.2,
      }).problem ?? "",
      /some-policy: no result within 0\.2 s$/u,
    );
    assert.ok(
      Date.now() - started < 30_000,
      "its child process is stopped too",
    );
  });
});

test("a missing checkout or entry file is reported before npm runs", () => {
  withNpm("exit 0", ({ standardsRoot }) => {
    for (const missing of [
      { ...target, standardsRoot: "" },
      { ...target, standardsRoot, entry: "gone.mjs" },
    ]) {
      assert.match(
        installStandardsComponent(missing).problem ?? "",
        /is missing from the melodic-software\/standards checkout/u,
      );
    }
  });
});
