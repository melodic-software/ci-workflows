import { type EmpiricalCase, HEAD_SHA, TRUSTED_OWNER } from "./empirical-matrix.fixture.ts";

export const TAKEOVER_CASES: readonly EmpiricalCase[] = Object.freeze([
  {
    id: "takeover: delete-lane-token action",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/actions/delete-lane-token/action.yml" }],
      hunks: [
        {
          filename: ".github/actions/delete-lane-token/action.yml",
          removedLines: [],
          addedLines: ["name: delete"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: merge-risk-policy engine self-edit",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [
        { filename: "packages/automation-core/src/capabilities/merge-risk-policy/actor-trust.ts" },
      ],
      hunks: [
        {
          filename: "packages/automation-core/src/capabilities/merge-risk-policy/actor-trust.ts",
          removedLines: [],
          addedLines: ["export const x = 1;"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: switches.json kill-switch config",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "switches.json" }],
      hunks: [{ filename: "switches.json", removedLines: [], addedLines: ['{"a":false}'] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "quoted-yaml: workflow uses quoted unpinned action",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: [
        {
          filename: ".github/workflows/ci.yml",
          removedLines: [],
          addedLines: ['      - uses: "owner/action@main"'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "quoted-yaml: workflow quoted write permission",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: [
        {
          filename: ".github/workflows/ci.yml",
          removedLines: [],
          addedLines: ['  contents: "write"'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "quoted-yaml: workflow quoted pull_request_target",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: [
        {
          filename: ".github/workflows/ci.yml",
          removedLines: [],
          addedLines: ['  "pull_request_target":'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "composite-action: unpinned action in .github/actions/**/action.yml",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/actions/custom/action.yml" }],
      hunks: [
        {
          filename: ".github/actions/custom/action.yml",
          removedLines: [],
          addedLines: ["      - uses: thirdparty/tool@v2"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: verify-trigger.yml gate workflow",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/verify-trigger.yml" }],
      hunks: [
        {
          filename: ".github/workflows/verify-trigger.yml",
          removedLines: [],
          addedLines: ["# comment"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: merge-pull-request.yml gate workflow",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/merge-pull-request.yml" }],
      hunks: [
        {
          filename: ".github/workflows/merge-pull-request.yml",
          removedLines: [],
          addedLines: ["# comment"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: shared kernel routine-paths.ts",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "packages/automation-core/src/shared/kernel/routine-paths.ts" }],
      hunks: [
        {
          filename: "packages/automation-core/src/shared/kernel/routine-paths.ts",
          removedLines: [],
          addedLines: ["export const x = 1;"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: shared kernel hard-billing-paths.ts",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "packages/automation-core/src/shared/kernel/hard-billing-paths.ts" }],
      hunks: [
        {
          filename: "packages/automation-core/src/shared/kernel/hard-billing-paths.ts",
          removedLines: [],
          addedLines: ["export const x = 1;"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "weakening: workflow removes check-trusted-trigger gate",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: [
        {
          filename: ".github/workflows/ci.yml",
          removedLines: ["      - uses: $/.github/actions/check-trusted-trigger"],
          addedLines: [],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "weakening: workflow removes permissions block",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: [
        {
          filename: ".github/workflows/ci.yml",
          removedLines: ["permissions: {}"],
          addedLines: [],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "widening: workflow switches action version tag to mutable branch ref",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: [
        {
          filename: ".github/workflows/ci.yml",
          removedLines: ["      - uses: actions/checkout@v4"],
          addedLines: ["      - uses: actions/checkout@main"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
]);
