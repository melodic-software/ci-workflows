import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildIntakeDossierHandoffPayload,
  evaluateIntakeAdmission,
  evaluateIntakeDossierChain,
  isTrustedOrgActor,
  resolveIntakeDossierHandoff,
  VALID_HANDOFF_COMMAND_LABELS,
} from "./index.mjs";

const VALID_TRACEPARENT =
  "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0cd902b7-01";
const VALID_HANDOFF_REASONS = new Set([
  "valid-handoff",
  "source-run-not-success",
  "handoff-artifact-missing",
  "invalid-handoff-json",
  "invalid-issue-number",
  "invalid-command-label",
  "invalid-traceparent",
]);

test("FSM invariant: resolveIntakeDossierHandoff exhaustive 384-state fail-closed proof", () => {
  const conclusions = [
    "success",
    "failure",
    "cancelled",
    "timed_out",
    "skipped",
    "neutral",
    "",
    undefined,
  ];
  const artifactFoundStates = [true, false, undefined];
  /** @type {readonly { readonly kind: string; readonly valid: boolean; readonly rawPayload: unknown }[]} */
  const payloads = [
    {
      kind: "valid-no-trace",
      valid: true,
      rawPayload: JSON.stringify({
        issueNumber: 42,
        commandLabel: "needs-exploration",
        traceparent: "",
      }),
    },
    {
      kind: "valid-trace",
      valid: true,
      rawPayload: JSON.stringify({
        issueNumber: 99,
        commandLabel: "all",
        traceparent: VALID_TRACEPARENT,
      }),
    },
    { kind: "missing-null", valid: false, rawPayload: null },
    { kind: "empty-str", valid: false, rawPayload: "" },
    { kind: "malformed-json", valid: false, rawPayload: "{broken" },
    { kind: "array-json", valid: false, rawPayload: "[]" },
    {
      kind: "zero-issue",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 0,
        commandLabel: "needs-exploration",
      }),
    },
    {
      kind: "negative-issue",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: -5,
        commandLabel: "needs-exploration",
      }),
    },
    {
      kind: "float-issue",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 12.5,
        commandLabel: "needs-exploration",
      }),
    },
    {
      kind: "string-issue",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: "42",
        commandLabel: "needs-exploration",
      }),
    },
    {
      kind: "invalid-cmd",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 42,
        commandLabel: "shell-exec",
      }),
    },
    {
      kind: "prune-cmd",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 42,
        commandLabel: "prune",
      }),
    },
    {
      kind: "zero-trace-id",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 42,
        commandLabel: "needs-research",
        traceparent: `00-${"0".repeat(32)}-00f067aa0cd902b7-01`,
      }),
    },
    {
      kind: "zero-span-id",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 42,
        commandLabel: "needs-research",
        traceparent: `00-4bf92f3577b34da6a3ce929d0e0e4736-${"0".repeat(16)}-01`,
      }),
    },
    {
      kind: "bad-traceparent",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 42,
        commandLabel: "needs-research",
        traceparent: "not-a-traceparent",
      }),
    },
    {
      kind: "non-string-traceparent",
      valid: false,
      rawPayload: JSON.stringify({
        issueNumber: 42,
        commandLabel: "needs-research",
        traceparent: 12345,
      }),
    },
  ];

  let statesChecked = 0;

  for (const runConclusion of conclusions) {
    for (const artifactFound of artifactFoundStates) {
      for (const entry of payloads) {
        const decision = resolveIntakeDossierHandoff({
          runConclusion,
          artifactFound,
          rawPayload: entry.rawPayload,
        });
        statesChecked += 1;

        assert.equal(VALID_HANDOFF_REASONS.has(decision.reason), true);

        const expectedInvoke =
          runConclusion === "success" && artifactFound !== false && entry.valid;
        assert.equal(
          decision.shouldInvoke,
          expectedInvoke,
          `mismatch for conclusion=${String(runConclusion)} found=${String(artifactFound)} kind=${entry.kind}`,
        );

        if (!decision.shouldInvoke) {
          assert.equal(decision.issueNumber, "");
          assert.equal(decision.commandLabel, "");
          assert.equal(decision.traceparent, "");
        } else {
          assert.equal(decision.reason, "valid-handoff");
          assert.match(decision.issueNumber, /^[1-9][0-9]*$/u);
        }
      }
    }
  }

  for (const commandLabel of VALID_HANDOFF_COMMAND_LABELS) {
    for (const traceparent of ["", VALID_TRACEPARENT]) {
      const built = buildIntakeDossierHandoffPayload({
        issueNumber: 77,
        commandLabel,
        traceparent,
      });
      const resolved = resolveIntakeDossierHandoff({
        runConclusion: "success",
        artifactFound: true,
        rawPayload: JSON.stringify(built),
      });
      assert.equal(resolved.shouldInvoke, true);
      assert.equal(resolved.issueNumber, "77");
      assert.equal(resolved.commandLabel, commandLabel);
      assert.equal(resolved.traceparent, traceparent);
    }
  }

  assert.equal(statesChecked, 384);
});

test("FSM invariant: evaluateIntakeDossierChain exhaustive 3,584-state trust-boundary proof", () => {
  const authorTypes = ["User", "Bot", "Mannequin", ""];
  const associations = [
    "OWNER",
    "MEMBER",
    "COLLABORATOR",
    "CONTRIBUTOR",
    "FIRST_TIME_CONTRIBUTOR",
    "NONE",
    "",
  ];
  const logins = ["owner-a", "github-actions[bot]", "evil-bot[bot]", ""];
  const commands = ["needs-exploration", "all", "prune", ""];
  let statesChecked = 0;

  for (const authorType of authorTypes) {
    for (const authorAssociation of associations) {
      for (const authorLogin of logins) {
        for (const hasUntrustedLabel of [false, true]) {
          for (const dossierCommand of commands) {
            for (const dossierEnabled of [true, false]) {
              for (const brokerValid of [true, false]) {
                const labels = hasUntrustedLabel
                  ? ["provenance: untrusted"]
                  : [];
                const actor = isTrustedOrgActor({
                  authorType,
                  authorAssociation,
                  authorLogin,
                  labels,
                });
                const decision = evaluateIntakeDossierChain({
                  authorType,
                  authorAssociation,
                  authorLogin,
                  labels,
                  dossierCommand,
                  dossierEnabled,
                  brokerUrl: brokerValid
                    ? "https://broker.example.test/token"
                    : "http://insecure.example.test/token",
                  brokerAudience: brokerValid ? "api:lanes-broker" : "",
                });
                statesChecked += 1;

                assert.equal(decision.trustedAuthor, actor.trusted);

                if (hasUntrustedLabel) {
                  assert.equal(decision.trustedAuthor, false);
                  assert.equal(decision.shouldChain, false);
                }
                if (
                  authorType === "Bot" &&
                  authorLogin !== "github-actions[bot]"
                ) {
                  assert.equal(decision.trustedAuthor, false);
                  assert.equal(decision.shouldChain, false);
                }
                if (
                  authorType !== "Bot" &&
                  authorAssociation !== "OWNER" &&
                  authorAssociation !== "MEMBER"
                ) {
                  assert.equal(decision.trustedAuthor, false);
                  assert.equal(decision.shouldChain, false);
                }
                if (!brokerValid || !dossierEnabled) {
                  assert.equal(decision.shouldChain, false);
                }

                const validCmd =
                  dossierCommand === "needs-exploration" ||
                  dossierCommand === "all";
                const expectedChain =
                  actor.trusted && validCmd && dossierEnabled && brokerValid;
                assert.equal(decision.shouldChain, expectedChain);
              }
            }
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 3584);
});

test("FSM invariant: evaluateIntakeAdmission exhaustive 320-state Q2, scope, and CONWIP proof", () => {
  const issueTypes = /** @type {const} */ ([
    "Bug",
    "Task",
    "Feature",
    undefined,
  ]);
  const bypassKinds = [
    "none",
    "human-author",
    "main-red",
    "changelog",
    "label-bypass",
  ];
  let statesChecked = 0;

  for (const issueType of issueTypes) {
    for (const needsHuman of [false, true]) {
      for (const scopeExcluded of [false, true]) {
        for (const bypassKind of bypassKinds) {
          for (const conwipEnabled of [false, true]) {
            for (const atHighWater of [false, true]) {
              const decision = evaluateIntakeAdmission({
                title: scopeExcluded
                  ? "Add telemetry telemetry-exporter feature"
                  : "Fix parser crash",
                body: scopeExcluded
                  ? "declined telemetry-exporter"
                  : "stack trace details",
                ...(issueType !== undefined ? { issueType } : {}),
                labels:
                  bypassKind === "label-bypass" ? ["main-red"] : ["triage"],
                needsHuman,
                isHumanAuthor: bypassKind === "human-author",
                isMainRed: bypassKind === "main-red",
                isChangelog: bypassKind === "changelog",
                conwipEnabled,
                readyQueueCount: atHighWater ? 25 : 5,
                conwipHighWater: 25,
                scopeEntries: scopeExcluded
                  ? [
                      {
                        id: "oos-telemetry",
                        source: ".out-of-scope/telemetry.md",
                        ruleIds: [],
                        pathPrefixes: [],
                        keywords: ["telemetry-exporter"],
                        reason: "declined out-of-scope telemetry exporter",
                      },
                    ]
                  : [],
              });
              statesChecked += 1;

              if (issueType === "Feature" || needsHuman || scopeExcluded) {
                assert.equal(decision.admitted, false);
                assert.equal(decision.bypassedBackpressure, false);
              } else if (bypassKind !== "none") {
                assert.equal(decision.admitted, true);
                assert.equal(decision.bypassedBackpressure, true);
              } else if (conwipEnabled && atHighWater) {
                assert.equal(decision.admitted, false);
                assert.equal(decision.bypassedBackpressure, false);
              } else {
                assert.equal(decision.admitted, true);
                assert.equal(decision.bypassedBackpressure, false);
              }
            }
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 320);
});
