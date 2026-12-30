import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { OWNER_STOPS_FILE_NAME, stageOwnerStops } from "./stage-owner-stops.mjs";

const CAPABILITIES = fileURLToPath(
  new URL("../../packages/automation-core/src/capabilities/", import.meta.url),
);

function stage(t, policy) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-stops-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "standards/review"), { recursive: true });
  fs.writeFileSync(path.join(root, "standards/review/policy-defaults.md"), policy);
  const contextDir = path.join(root, "context");
  stageOwnerStops({ STANDARDS_DIR: root, CONTEXT_DIR: contextDir });
  return fs.readFileSync(path.join(contextDir, OWNER_STOPS_FILE_NAME), "utf8");
}

test("the agent gets the owner stop contract and nothing else of the policy", (t) => {
  const section = "## Owner stop contract\n\n- **Cost:** anything new.\n\n### Detail\n\ntext\n\n";
  assert.equal(stage(t, `# Policy\n\nIntro\n\n${section}## Axes\n\nother\n`), section);
  assert.equal(stage(t, `# Policy\n\n${section}`), section);
});

test("a run without the list stops", (t) => {
  assert.throws(() => stage(t, "# Policy\n\n## Axes\n"), /cannot be read/u);
  assert.throws(() => stageOwnerStops({ STANDARDS_DIR: "", CONTEXT_DIR: "x" }), /STANDARDS_DIR/u);
});

test("every prompt that can change work and ask for a person reads the one list", () => {
  const asks = /"needs[-_]human"/u;
  const missing = fs
    .globSync("*/*.manifest.json", { cwd: CAPABILITIES })
    .map((file) => ({
      prompt: file.replace(/\.manifest\.json$/u, ".md"),
      schema: path.basename(
        JSON.parse(fs.readFileSync(path.join(CAPABILITIES, file), "utf8")).outputSchema,
      ),
    }))
    .filter(({ prompt, schema }) =>
      asks.test(fs.readFileSync(path.join(CAPABILITIES, path.dirname(prompt), schema), "utf8")),
    )
    .filter(
      ({ prompt }) =>
        !fs.readFileSync(path.join(CAPABILITIES, prompt), "utf8").includes(OWNER_STOPS_FILE_NAME),
    )
    .map(({ prompt }) => prompt);
  assert.deepEqual(missing, []);
});
