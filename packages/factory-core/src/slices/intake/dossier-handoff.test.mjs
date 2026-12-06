import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildIntakeDossierHandoffPayload,
  INTAKE_DOSSIER_HANDOFF_ARTIFACT_NAME,
  INTAKE_DOSSIER_HANDOFF_FILENAME,
  resolveIntakeDossierHandoff,
  VALID_HANDOFF_COMMAND_LABELS,
} from "./index.mjs";

const VALID_TRACEPARENT =
  "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa00a902b7-01";

test("buildIntakeDossierHandoffPayload emits canonical schema for valid commands and rejects malformed inputs", () => {
  assert.equal(
    INTAKE_DOSSIER_HANDOFF_ARTIFACT_NAME,
    "factory-intake-dossier-handoff",
  );
  assert.equal(INTAKE_DOSSIER_HANDOFF_FILENAME, "handoff.json");
  assert.deepEqual(VALID_HANDOFF_COMMAND_LABELS, [
    "needs-exploration",
    "needs-research",
    "needs-prototype",
    "all",
  ]);

  for (const commandLabel of VALID_HANDOFF_COMMAND_LABELS) {
    const payload = buildIntakeDossierHandoffPayload({
      issueNumber: 91,
      commandLabel,
      traceparent: VALID_TRACEPARENT,
    });
    assert.deepEqual(payload, {
      issueNumber: 91,
      commandLabel,
      traceparent: VALID_TRACEPARENT,
    });
  }

  assert.deepEqual(
    buildIntakeDossierHandoffPayload({
      issueNumber: 7,
      commandLabel: "needs-exploration",
    }),
    {
      issueNumber: 7,
      commandLabel: "needs-exploration",
      traceparent: "",
    },
  );

  for (const badIssue of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () =>
        buildIntakeDossierHandoffPayload({
          issueNumber: badIssue,
          commandLabel: "needs-exploration",
        }),
      /issueNumber/u,
    );
  }

  for (const badCommand of ["", "prune", "needs-human", "bug"]) {
    assert.throws(
      () =>
        buildIntakeDossierHandoffPayload({
          issueNumber: 42,
          commandLabel: badCommand,
        }),
      /commandLabel/u,
    );
  }

  for (const badTrace of [
    "not-a-traceparent",
    "00-00000000000000000000000000000000-00f067aa00a902b7-01",
    "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
    "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa00a902b7-01",
  ]) {
    assert.throws(
      () =>
        buildIntakeDossierHandoffPayload({
          issueNumber: 42,
          commandLabel: "needs-exploration",
          traceparent: badTrace,
        }),
      /traceparent/u,
    );
  }
});

test("resolveIntakeDossierHandoff validates schema and fails closed on non-success runs or malformed payloads", () => {
  const valid = resolveIntakeDossierHandoff({
    runConclusion: "success",
    artifactFound: true,
    rawPayload: JSON.stringify({
      issueNumber: 123,
      commandLabel: "needs-research",
      traceparent: VALID_TRACEPARENT,
    }),
  });
  assert.deepEqual(valid, {
    shouldInvoke: true,
    reason: "valid-handoff",
    issueNumber: "123",
    commandLabel: "needs-research",
    traceparent: VALID_TRACEPARENT,
  });

  const validNoTrace = resolveIntakeDossierHandoff({
    runConclusion: "success",
    artifactFound: true,
    rawPayload: JSON.stringify({
      issueNumber: 124,
      commandLabel: "all",
      traceparent: "",
    }),
  });
  assert.deepEqual(validNoTrace, {
    shouldInvoke: true,
    reason: "valid-handoff",
    issueNumber: "124",
    commandLabel: "all",
    traceparent: "",
  });

  for (const conclusion of [
    "failure",
    "cancelled",
    "skipped",
    "timed_out",
    "startup_failure",
    "",
    undefined,
  ]) {
    const res = resolveIntakeDossierHandoff({
      runConclusion: conclusion,
      artifactFound: true,
      rawPayload: JSON.stringify({
        issueNumber: 123,
        commandLabel: "needs-exploration",
        traceparent: VALID_TRACEPARENT,
      }),
    });
    assert.equal(res.shouldInvoke, false);
    assert.equal(res.reason, "source-run-not-success");
    assert.equal(res.issueNumber, "");
    assert.equal(res.commandLabel, "");
  }

  for (const missingCase of [
    { runConclusion: "success", artifactFound: false, rawPayload: "" },
    { runConclusion: "success", artifactFound: true, rawPayload: "" },
    { runConclusion: "success", artifactFound: true, rawPayload: null },
  ]) {
    const res = resolveIntakeDossierHandoff(missingCase);
    assert.equal(res.shouldInvoke, false);
    assert.equal(res.reason, "handoff-artifact-missing");
  }

  for (const badJson of ["{not-json", "null", "[]", '"hello"', "42"]) {
    const res = resolveIntakeDossierHandoff({
      runConclusion: "success",
      artifactFound: true,
      rawPayload: badJson,
    });
    assert.equal(res.shouldInvoke, false);
    assert.equal(res.reason, "invalid-handoff-json");
  }

  for (const badIssuePayload of [
    { commandLabel: "needs-exploration", traceparent: "" },
    { issueNumber: 0, commandLabel: "needs-exploration", traceparent: "" },
    { issueNumber: -5, commandLabel: "needs-exploration", traceparent: "" },
    { issueNumber: 3.14, commandLabel: "needs-exploration", traceparent: "" },
    { issueNumber: "91", commandLabel: "needs-exploration", traceparent: "" },
    { issueNumber: null, commandLabel: "needs-exploration", traceparent: "" },
  ]) {
    const res = resolveIntakeDossierHandoff({
      runConclusion: "success",
      artifactFound: true,
      rawPayload: JSON.stringify(badIssuePayload),
    });
    assert.equal(res.shouldInvoke, false);
    assert.equal(res.reason, "invalid-issue-number");
  }

  for (const badCommand of ["", "prune", "needs-human", "unknown", 123, null]) {
    const res = resolveIntakeDossierHandoff({
      runConclusion: "success",
      artifactFound: true,
      rawPayload: JSON.stringify({
        issueNumber: 91,
        commandLabel: badCommand,
        traceparent: "",
      }),
    });
    assert.equal(res.shouldInvoke, false);
    assert.equal(res.reason, "invalid-command-label");
  }

  for (const badTrace of [
    "invalid",
    "00-00000000000000000000000000000000-00f067aa00a902b7-01",
    12345,
  ]) {
    const res = resolveIntakeDossierHandoff({
      runConclusion: "success",
      artifactFound: true,
      rawPayload: JSON.stringify({
        issueNumber: 91,
        commandLabel: "needs-exploration",
        traceparent: badTrace,
      }),
    });
    assert.equal(res.shouldInvoke, false);
    assert.equal(res.reason, "invalid-traceparent");
  }
});
