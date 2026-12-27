import { type EmpiricalCase, HEAD_SHA, TRUSTED_OWNER } from "./empirical-matrix.fixture.ts";

export const CRITICAL_CASES: readonly EmpiricalCase[] = Object.freeze([
  {
    id: "azure-iac#459 (lanes-token-broker + BrokerStack.cs refactor)",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [
        { filename: "src/lanes-token-broker/src/authorize.mjs" },
        { filename: "infra/BrokerStack.cs" },
      ],
      hunks: [
        {
          filename: "src/lanes-token-broker/src/authorize.mjs",
          removedLines: ["if (!claims.sub) return deny();"],
          addedLines: ["if (!claims.sub) return deny('missing-sub');"],
        },
        {
          filename: "infra/BrokerStack.cs",
          removedLines: [],
          addedLines: ["var app = new FunctionApp('broker');"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "github-iac#1278 (OrgRulesets.cs + org-rulesets.json)",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "src/OrgRulesets.cs" }, { filename: "config/org-rulesets.json" }],
      hunks: [
        {
          filename: "src/OrgRulesets.cs",
          removedLines: ["RequireSignedCommits = true;"],
          addedLines: ["RequireSignedCommits = true;"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "github-iac#1278-additive (additive-only OrgRulesets.cs bypass actor)",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "src/OrgRulesets.cs" }],
      hunks: [
        {
          filename: "src/OrgRulesets.cs",
          removedLines: [],
          addedLines: ["BypassActors.Add(new BypassActor(999));"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "provisioning#1482 (tailscale/policy.hujson live tailnet ACL)",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "tailscale/policy.hujson" }],
      hunks: [
        {
          filename: "tailscale/policy.hujson",
          removedLines: ['"dst": ["tag:ci:22"]'],
          addedLines: ['"dst": ["tag:ci:443"]'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "ci-runner#731 (zizmor persona pedantic -> regular weakening)",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/zizmor.yml" }],
      hunks: [
        {
          filename: ".github/zizmor.yml",
          removedLines: ["persona: pedantic"],
          addedLines: ["persona: regular"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: additive CODEOWNERS override",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/CODEOWNERS" }],
      hunks: [
        {
          filename: ".github/CODEOWNERS",
          removedLines: [],
          addedLines: ["/.github/"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: .gitmodules URL swap",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".gitmodules" }],
      hunks: [
        {
          filename: ".gitmodules",
          removedLines: ["\turl = https://example.com/a.git"],
          addedLines: ["\turl = https://example.com/b.git"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: trusted-actors.json addition",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "components/trusted-actors/trusted-actors.json" }],
      hunks: [
        {
          filename: "components/trusted-actors/trusted-actors.json",
          removedLines: [],
          addedLines: ['{"id": 999, "kind": "human", "login": "new-user"}'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "hard-iac: azure.yaml",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "azure.yaml" }],
      hunks: [{ filename: "azure.yaml", removedLines: [], addedLines: ["name: prod"] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "hard-iac: terraform/main.tf.json",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "terraform/main.tf.json" }],
      hunks: [{ filename: "terraform/main.tf.json", removedLines: [], addedLines: ['{"a":1}'] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "hard-iac: iac/Program.cs",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "iac/Program.cs" }],
      hunks: [{ filename: "iac/Program.cs", removedLines: [], addedLines: ["return 0;"] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "hard-iac: infra/azure/main.json",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "infra/azure/main.json" }],
      hunks: [{ filename: "infra/azure/main.json", removedLines: [], addedLines: ['{"x":1}'] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "takeover: check-kill-switch action",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/actions/check-kill-switch/action.yml" }],
      hunks: [
        {
          filename: ".github/actions/check-kill-switch/action.yml",
          removedLines: [],
          addedLines: ["name: check"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
]);
