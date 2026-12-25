import assert from "node:assert/strict";
import test from "node:test";

import {
  type EvaluateMergeRiskPolicyInput,
  evaluateMergeRiskPolicy,
  parseUnifiedDiffHunks,
  type RiskPolicyTier,
} from "./index.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

const TRUSTED_OWNER = Object.freeze({
  isSameRepo: true,
  authorLogin: "org-owner",
  authorId: 101,
  trustedOwnerIds: [101],
});

interface EmpiricalCase {
  readonly id: string;
  readonly expectedTier: RiskPolicyTier;
  readonly expectedHold: boolean;
  readonly input: EvaluateMergeRiskPolicyInput;
}

const EMPIRICAL_REVERSIBLE_OR_FP_CASES: readonly EmpiricalCase[] = Object.freeze([
  {
    id: "claude-code-plugins#24191 (permission-plane-lint.awk + changelog)",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [
        {
          filename:
            "plugins/harness-config/skills/audit-permission-state/scripts/permission-plane-lint.awk",
        },
        { filename: "CHANGELOG.md" },
      ],
      hunks: [
        {
          filename:
            "plugins/harness-config/skills/audit-permission-state/scripts/permission-plane-lint.awk",
          addedLines: ["count += 1"],
          removedLines: ["count = count + 1"],
        },
        {
          filename: "CHANGELOG.md",
          addedLines: ["- fix changelog entry"],
          removedLines: [],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "standards#1796 (gitleaks-content.toml container path exemption)",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "components/gitleaks/gitleaks-content.toml" }],
      hunks: [
        {
          filename: "components/gitleaks/gitleaks-content.toml",
          addedLines: ['  """/workspace/(?:node|vscode)\\b""",'],
          removedLines: [],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "claude-code-plugins#24180 (disableAllHooks + required-permissions.md)",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [
        { filename: "plugins/harness-config/skills/audit/reference/required-permissions.md" },
        { filename: "plugins/harness-config/scripts/hooks-precedence.mjs" },
      ],
      hunks: [
        {
          filename: "plugins/harness-config/skills/audit/reference/required-permissions.md",
          addedLines: ["Document disableAllHooks precedence."],
          removedLines: [],
        },
        {
          filename: "plugins/harness-config/scripts/hooks-precedence.mjs",
          addedLines: ["if (cfg.disableAllHooks) return false;"],
          removedLines: [],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "standards#1795 (workflow adds tighter static checks)",
    expectedTier: "allow-with-digest",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [
        { filename: ".github/workflows/_pr-policy-checks.yml" },
        { filename: ".github/workflows/actions.lock" },
      ],
      hunks: [
        {
          filename: ".github/workflows/_pr-policy-checks.yml",
          addedLines: ["      - name: Run ruff and ast-grep checks", "        run: ruff check ."],
          removedLines: [],
        },
        {
          filename: ".github/workflows/actions.lock",
          addedLines: ['"sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"'],
          removedLines: ['"sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "ci-workflows#2202 (cron frequency reduction weekly -> monthly)",
    expectedTier: "allow-with-digest",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/maintenance-run-review-evals.yml" }],
      hunks: [
        {
          filename: ".github/workflows/maintenance-run-review-evals.yml",
          removedLines: ["    - cron: '0 6 * * 1'"],
          addedLines: ["    - cron: '0 6 1 * *'"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "claude-code-account-rotation#860 (automation.json affectedTestCommand)",
    expectedTier: "allow-with-digest",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "automation.json" }],
      hunks: [
        {
          filename: "automation.json",
          removedLines: ['"affectedTestCommand": "dotnet test"'],
          addedLines: ['"affectedTestCommand": "dotnet run --project tests"'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "claude-code-plugins#24163 (melodic-standards-sync actions.lock bump)",
    expectedTier: "allow-with-digest",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: {
        isSameRepo: true,
        authorLogin: "melodic-standards-sync[bot]",
        authorIsBot: true,
      },
      files: [
        { filename: ".github/workflows/actions.lock" },
        { filename: "scripts/content-scan.sh" },
      ],
      hunks: [
        {
          filename: ".github/workflows/actions.lock",
          removedLines: ['"sha": "1111111111111111111111111111111111111111"'],
          addedLines: ['"sha": "2222222222222222222222222222222222222222"'],
        },
        {
          filename: "scripts/content-scan.sh",
          removedLines: ["VERSION=1"],
          addedLines: ["VERSION=2"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "ci-workflows#2194 (melodic-release PowerShell runtime bump)",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: {
        isSameRepo: true,
        authorLogin: "melodic-release[bot]",
        authorIsBot: true,
      },
      files: [{ filename: ".github/actions/setup-agent-runner/stage-runtimes.sh" }],
      hunks: [
        {
          filename: ".github/actions/setup-agent-runner/stage-runtimes.sh",
          removedLines: ['PWSH_VERSION="7.5.12"'],
          addedLines: ['PWSH_VERSION="7.5.13"'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "claude-code-plugins#24115 (plugin runner reference markdown)",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "plugins/autonomy/reference/runner/escalation.md" }],
      hunks: [
        {
          filename: "plugins/autonomy/reference/runner/escalation.md",
          removedLines: ["Old escalation prose."],
          addedLines: ["Updated escalation prose."],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "ci-workflows#2180 (secret redaction hardening)",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/scripts/token-redaction.mjs" }],
      hunks: [
        {
          filename: ".github/scripts/token-redaction.mjs",
          removedLines: [],
          addedLines: [
            "export function redactAzureSecret(text) { return text.replace(/~8Q~/g, '[REDACTED]'); }",
          ],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "claude-code-account-rotation#844 (dead-code removal in SandboxAdapters.cs)",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "src/Sandbox/SandboxAdapters.cs" }],
      hunks: [
        {
          filename: "src/Sandbox/SandboxAdapters.cs",
          removedLines: ["private static void UnusedHelper() {}"],
          addedLines: [],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "dotfiles#2656 (docs/review/policy.md wording deduplication)",
    expectedTier: "allow-with-digest",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "docs/review/policy.md" }],
      hunks: [
        {
          filename: "docs/review/policy.md",
          removedLines: ["Duplicate phrasing line."],
          addedLines: ["Concise phrasing line."],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "claude-code-plugins#23758 (CI workflow + automation.json parallelization)",
    expectedTier: "allow-with-digest",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [
        { filename: ".github/workflows/_pr-run-checks.yml" },
        { filename: "automation.json" },
      ],
      hunks: [
        {
          filename: ".github/workflows/_pr-run-checks.yml",
          removedLines: ["        run: bash scripts/run-all.sh"],
          addedLines: ["        run: bash scripts/run-all.sh --parallel"],
        },
        {
          filename: "automation.json",
          removedLines: ['"affectedTestCommand": "bash scripts/test.sh"'],
          addedLines: ['"affectedTestCommand": "bash scripts/test.sh --parallel"'],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
]);

const EMPIRICAL_CRITICAL_HOLD_CASES: readonly EmpiricalCase[] = Object.freeze([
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
]);

test("empirical matrix: all 13 false-positive/reversible open PR shapes evaluate to allow or allow-with-digest", () => {
  for (const item of EMPIRICAL_REVERSIBLE_OR_FP_CASES) {
    const decision = evaluateMergeRiskPolicy(item.input);
    assert.equal(
      decision.tier,
      item.expectedTier,
      `${item.id}: expected tier ${item.expectedTier}`,
    );
    assert.equal(
      decision.holdRequired,
      item.expectedHold,
      `${item.id}: expected holdRequired=${String(item.expectedHold)}`,
    );
  }
});

test("empirical matrix: all critical live-prod, org-ruleset, token-broker, and control-weakening PR shapes hold", () => {
  for (const item of EMPIRICAL_CRITICAL_HOLD_CASES) {
    const decision = evaluateMergeRiskPolicy(item.input);
    assert.equal(
      decision.tier,
      item.expectedTier,
      `${item.id}: expected tier ${item.expectedTier}`,
    );
    assert.equal(
      decision.holdRequired,
      item.expectedHold,
      `${item.id}: expected holdRequired=${String(item.expectedHold)}`,
    );
  }
});

test("parseUnifiedDiffHunks parses additions, deletions, deleted files, and git-quoted paths", () => {
  const patch = [
    "diff --git a/.github/zizmor.yml b/.github/zizmor.yml",
    "--- a/.github/zizmor.yml",
    "+++ b/.github/zizmor.yml",
    "@@ -1 +1 @@",
    "-persona: pedantic",
    "+persona: regular",
    "diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS",
    "deleted file mode 100644",
    "--- a/.github/CODEOWNERS",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-* @org-owner",
    'diff --git "a/docs/my file.md" "b/docs/my file.md"',
    '--- "a/docs/my file.md"',
    '+++ "b/docs/my file.md"',
    "@@ -1 +1 @@",
    "-old",
    "+new",
    'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"',
    '--- "a/docs/caf\\303\\251.md"',
    '+++ "b/docs/caf\\303\\251.md"',
    "@@ -1 +1 @@",
    "-before",
    "+after",
  ].join("\n");

  const hunks = parseUnifiedDiffHunks(patch);
  assert.equal(hunks.length, 4);
  assert.deepEqual(hunks[0], {
    filename: ".github/zizmor.yml",
    addedLines: ["persona: regular"],
    removedLines: ["persona: pedantic"],
  });
  assert.deepEqual(hunks[1], {
    filename: ".github/CODEOWNERS",
    addedLines: [],
    removedLines: ["* @org-owner"],
  });
  assert.deepEqual(hunks[2], {
    filename: "docs/my file.md",
    addedLines: ["new"],
    removedLines: ["old"],
  });
  assert.deepEqual(hunks[3], {
    filename: "docs/café.md",
    addedLines: ["after"],
    removedLines: ["before"],
  });
});
