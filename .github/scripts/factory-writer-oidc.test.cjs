"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

test("all four factory writer workflows wire optional OIDC broker minting with least-privilege separation", () => {
  const writers = [
    {
      file: "factory-pr-pipeline-unblock.yml",
      jobs: [
        {
          id: "publish-unblock",
          lane: "factory-pr-pipeline-unblock",
          activity: "unblock",
          hasPrNumber: true,
        },
      ],
    },
    {
      file: "factory-work.yml",
      jobs: [
        {
          id: "push-work",
          lane: "factory-work",
          activity: "resolve-issue",
          hasPrNumber: false,
        },
        {
          id: "publish-work",
          lane: "factory-work",
          activity: "open-pr",
          hasPrNumber: false,
        },
      ],
    },
    {
      file: "factory-sweep.yml",
      jobs: [
        {
          id: "push-sweep",
          lane: "factory-sweep",
          activity: "simplify",
          hasPrNumber: false,
        },
        {
          id: "publish-sweep",
          lane: "factory-sweep",
          activity: "open-pr",
          hasPrNumber: false,
        },
      ],
    },
    {
      file: "factory-dossier.yml",
      jobs: [
        {
          id: "publish-dossier",
          lane: "factory-dossier",
          activity: null,
          hasPrNumber: false,
        },
      ],
    },
  ];

  for (const writer of writers) {
    const { doc } = readWorkflow(writer.file);
    const inputs = doc.on.workflow_call.inputs;
    for (const inputName of ["broker-url", "broker-audience"]) {
      assert.ok(
        inputs[inputName] !== undefined,
        `${writer.file} must expose optional ${inputName} input`,
      );
      assert.notEqual(
        inputs[inputName].required,
        true,
        `${writer.file} ${inputName} must stay optional`,
      );
      assert.equal(inputs[inputName].default, "");
    }
    assert.deepEqual(doc.permissions, { contents: "read" });

    for (const spec of writer.jobs) {
      const job = doc.jobs[spec.id];
      assert.ok(job !== undefined, `${writer.file} missing job ${spec.id}`);
      assert.equal(
        job.permissions?.["id-token"],
        "write",
        `${writer.file}:${spec.id} must declare id-token: write`,
      );
      const mintStep = job.steps.find(
        (step) =>
          step.id === "mint" &&
          step.uses === "$/.github/actions/request-lane-token",
      );
      assert.ok(
        mintStep !== undefined,
        `${writer.file}:${spec.id} must mint via $/.github/actions/request-lane-token`,
      );
      assert.equal(mintStep.with?.lane, spec.lane);
      if (spec.activity !== null) {
        assert.equal(mintStep.with?.activity, spec.activity);
      }
      if (spec.hasPrNumber) {
        assert.equal(mintStep.with?.["pr-number"], `\${{ inputs.pr-number }}`);
      } else {
        assert.equal(mintStep.with?.["pr-number"], undefined);
      }
    }
  }

  const workDoc = readWorkflow("factory-work.yml").doc;
  assert.equal(
    workDoc.jobs["publish-work"].steps.find((s) => s.id === "publish")?.with?.[
      "github-token"
    ],
    `\${{ steps.mint.outputs.token || github.token }}`,
  );
  const sweepDoc = readWorkflow("factory-sweep.yml").doc;
  assert.equal(
    sweepDoc.jobs["publish-sweep"].steps.find((s) => s.id === "open")?.with?.[
      "github-token"
    ],
    `\${{ steps.mint.outputs.token || github.token }}`,
  );
  const unblockDoc = readWorkflow("factory-pr-pipeline-unblock.yml").doc;
  assert.equal(
    unblockDoc.jobs["publish-unblock"].steps.find((s) => s.id === "push")?.with
      ?.token,
    `\${{ secrets.PUSH_TOKEN || steps.mint.outputs.token || github.token }}`,
  );
  const dossierDoc = readWorkflow("factory-dossier.yml").doc;
  assert.equal(
    dossierDoc.jobs["publish-dossier"].steps.find((s) => s.id === "push")?.with
      ?.token,
    `\${{ steps.mint.outputs.token || github.token }}`,
  );
  assert.equal(
    dossierDoc.jobs["publish-dossier"].steps.find((s) => s.id === "prune")
      ?.with?.["github-token"],
    `\${{ steps.mint.outputs.token || github.token }}`,
  );
});

const MINTS_WITHOUT_REVOKE = new Set([
  "factory-pr-pipeline-merge.yml:reconcile-merge",
]);

test("every workflow job that mints a lane token revokes it in a warning-only last step", () => {
  const seen = new Set();
  for (const file of fs.readdirSync(
    path.join(REPO_ROOT, ".github", "workflows"),
  )) {
    if (!/\.ya?ml$/u.test(file)) continue;
    const { doc } = readWorkflow(file);
    for (const [jobId, { steps = [], outputs = {} }] of Object.entries(
      doc.jobs ?? {},
    )) {
      const mints = steps.filter((step) =>
        step.uses?.includes("/request-lane-token"),
      );
      if (mints.length === 0) continue;
      const where = `${file}:${jobId}`;
      seen.add(where);
      const revokes = steps.filter((step) =>
        step.uses?.includes("/delete-lane-token"),
      );
      if (MINTS_WITHOUT_REVOKE.has(where)) {
        assert.equal(revokes.length, 0, `${where}: drop the exemption`);
        continue;
      }
      assert.doesNotMatch(
        JSON.stringify(outputs),
        /outputs\.token/u,
        `${where}: a later job must not receive a revoked token`,
      );
      assert.equal(revokes.length, mints.length, where);
      assert.deepEqual(
        steps.slice(-mints.length).map(({ name, ...step }) => step),
        mints.map(({ id }) => ({
          if: `\${{ always() && steps.${id}.outputs.token != '' }}`,
          "continue-on-error": true,
          "timeout-minutes": 1,
          uses: "$/.github/actions/delete-lane-token",
          with: { token: `\${{ steps.${id}.outputs.token }}` },
        })),
        `${where}: the last step must revoke; always() also covers cancelled runs`,
      );
    }
  }
  for (const where of MINTS_WITHOUT_REVOKE) {
    assert.ok(seen.has(where), `${where}: drop the exemption`);
  }
  assert.ok(seen.size > MINTS_WITHOUT_REVOKE.size);

  const action = parseWorkflow(
    fs.readFileSync(
      path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "delete-lane-token",
        "action.yml",
      ),
      "utf8",
    ),
  );
  const [script] = action.runs.steps;
  assert.equal(
    script.if,
    `\${{ always() }}`,
    "a cancel that arrives mid-revoke must not stop it",
  );
  assert.equal(script.env?.LANE_TOKEN, `\${{ inputs.token }}`);
  assert.equal(script.run, `bash "$GITHUB_ACTION_PATH/revoke.sh"`);
});
