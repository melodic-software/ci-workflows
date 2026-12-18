import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { assertQuiet, fakeGithub, runPublish, withPrepared } =
  require("./standards-sync-fixtures.cjs") as {
    readonly assertQuiet: (logs: string) => void;
    readonly fakeGithub: (options: Record<string, unknown>) => unknown;
    readonly runPublish: (
      root: string,
      prepared: { readonly target: string },
      github: unknown,
      options?: { readonly env?: Record<string, string> },
    ) => Promise<{
      readonly logs: string;
      readonly outputs: Record<string, string>;
    }>;
    readonly withPrepared: (
      fn: (
        root: string,
        prepared: { readonly target: string },
      ) => Promise<void>,
    ) => Promise<void>;
  };

test("REPOSITORY and OPTIONS_JSON resolve target identity, paths, and options fail-closed", () =>
  withPrepared(async (root, prepared) => {
    const bodyPath = path.join(root, "from-default-body.md");
    fs.writeFileSync(bodyPath, "Fixture body.\n");
    const run = await runPublish(root, prepared, fakeGithub({}), {
      env: {
        OWNER: "",
        REPO: "",
        REPOSITORY: "fixture-owner/fixture-repo",
        BRANCH: "",
        TITLE: "",
        LABELS: "",
        TARGET_PATH: "",
        BODY_PATH: "",
        DEFAULT_TARGET_PATH: prepared.target,
        DEFAULT_BODY_PATH: bodyPath,
        OPTIONS_JSON: JSON.stringify({
          branch: "chore/standards-sync",
          title: "chore: sync standards components",
          labels: "standards-sync",
        }),
      },
    });
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.equal(run.outputs["pull-request-number"], "41");
    assert.equal(run.outputs["pull-request-branch"], "chore/standards-sync");

    const badJson = await runPublish(root, prepared, fakeGithub({}), {
      env: { OPTIONS_JSON: "{bad" },
    });
    assert.match(
      badJson.logs,
      /failed: Publishing the sync PR stopped: OPTIONS_JSON is not valid JSON\.$/u,
    );

    const badRepo = await runPublish(root, prepared, fakeGithub({}), {
      env: { OWNER: "", REPO: "", REPOSITORY: "not-a-repo" },
    });
    assert.match(
      badRepo.logs,
      /failed: Publishing the sync PR stopped: REPOSITORY must be in owner\/repo form\.$/u,
    );
  }));
