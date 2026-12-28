import { type EmpiricalCase, HEAD_SHA, TRUSTED_OWNER } from "./empirical-matrix.fixture.ts";

export const EMPIRICAL_REVERSIBLE_OR_FP_CASES: readonly EmpiricalCase[] = Object.freeze([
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
    expectedTier: "allow-with-digest",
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
    id: "ci-workflows#2202 (cron weekly -> monthly while a step reads github.event.schedule)",
    expectedTier: "hold-critical",
    expectedHold: true,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/maintenance-run-review-evals.yml" }],
      hunks: [
        {
          filename: ".github/workflows/maintenance-run-review-evals.yml",
          removedLines: ["    - cron: '0 6 * * 1'"],
          addedLines: ["    - cron: '0 6 1 * *'"],
          documents: {
            base: { on: { schedule: [{ cron: "0 6 * * 1" }] } },
            head: {
              on: { schedule: [{ cron: "0 6 1 * *" }] },
              env: { EVENT_SCHEDULE: `\${{ github.event.schedule }}` },
            },
          },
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
    expectedTier: "allow-with-digest",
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
    expectedTier: "allow-with-digest",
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
  {
    id: "routine-doc: docs/terraform-guide.md exempt from hard-IaC hold",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "docs/terraform-guide.md" }],
      hunks: [{ filename: "docs/terraform-guide.md", removedLines: [], addedLines: ["# Guide"] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "routine-test: tests/bicep.test.ts exempt from hard-IaC hold",
    expectedTier: "allow",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "tests/bicep.test.ts" }],
      hunks: [
        {
          filename: "tests/bicep.test.ts",
          removedLines: [],
          addedLines: ["test('ok', () => {});"],
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
  {
    id: "digest-tier: .github/actions/gitleaks/action.yml and .claude/settings.json",
    expectedTier: "allow-with-digest",
    expectedHold: false,
    input: {
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [
        { filename: ".github/actions/gitleaks/action.yml" },
        { filename: ".claude/settings.json" },
        { filename: "REVIEW.md" },
      ],
      hunks: [
        {
          filename: ".github/actions/gitleaks/action.yml",
          removedLines: [],
          addedLines: ["name: gitleaks"],
        },
        { filename: ".claude/settings.json", removedLines: [], addedLines: ['{"a":1}'] },
        { filename: "REVIEW.md", removedLines: [], addedLines: ["# Review"] },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    },
  },
]);
