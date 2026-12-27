const CHECKS_PATH = ".github/workflows/pr-require-checks.yml";
export const LOCK_PATH = ".github/workflows/actions.lock";

export const SETUP_NODE = "actions/setup-node@v7";

export const lockEntry = (key, commit) => `    '${key}':
        ref: 'pinned'
        commit: 'sha1-${commit.repeat(40)}'`;

export const ACTIONS_LOCK = [
  "version: 'v0.0.3'",
  "dependencies:",
  lockEntry("actions/checkout@v7", "a"),
  lockEntry(SETUP_NODE, "b"),
  lockEntry("melodic-software/ci-workflows@main", "c"),
  lockEntry("astral-sh/setup-uv@v9", "d"),
].join("\n");

export const agentPrompts230 = {
  path: CHECKS_PATH,
  base: `name: PR Require Checks
on:
  pull_request:
permissions:
  contents: read
jobs:
  check-web:
    name: Check Web
    steps:
      - run: npm run build
`,
  edits: [
    [
      "      - run: npm run build\n",
      `      - run: npm run build

  check-evals:
    name: Check Evals
    needs: run-checks
    if: \${{ !cancelled() && needs.run-checks.result != 'skipped' && !contains(needs.run-checks.outputs.results, '"evals":"false"') }}
    steps:
      - name: Check out repository
        uses: actions/checkout@v7
        with:
          fetch-depth: 1
          persist-credentials: false
      - name: Set up Node
        uses: actions/setup-node@v7
        with:
          node-version-file: .node-version
`,
    ],
  ],
};

export const claudeCodePlugins24292 = {
  path: ".github/workflows/pr-test-platforms.yml",
  base: `name: PR Test Platforms
on:
  pull_request:
  schedule:
    - cron: '23 6 * * *'
jobs:
  select-tests-windows:
    name: Select Tests Windows
    if: \${{ github.event.pull_request.draft != true }}
    runs-on: ubuntu-24.04-arm
    steps:
      - run: ./select.sh
  test-windows:
    name: Test Windows
    needs: [select-tests-windows]
    if: \${{ needs.select-tests-windows.outputs.run-windows == 'true' }}
    runs-on: windows-2025
    steps:
      - name: Set up Python
        uses: actions/setup-python@v7
      - name: Set up Node
        uses: actions/setup-node@v7
`,
  edits: [
    [
      "jobs:\n",
      `jobs:
  check-delta:
    name: Check Commit Delta
    if: \${{ github.event_name == 'schedule' }}
    permissions:
      actions: read
    steps:
      - uses: $/.github/actions/check-commit-delta
`,
    ],
    [
      `    if: \${{ github.event.pull_request.draft != true }}\n`,
      `    needs: [check-delta]
    if: \${{ !cancelled() && github.event.pull_request.draft != true && (github.event_name != 'schedule' || needs.check-delta.outputs.should-run == 'true') }}
`,
    ],
    [
      `if: \${{ needs.select-tests-windows.outputs.run-windows == 'true' }}`,
      `if: \${{ !cancelled() && needs.select-tests-windows.result == 'success' && needs.select-tests-windows.outputs.run-windows == 'true' }}`,
    ],
    [
      `      - name: Set up Python
        uses: actions/setup-python@v7
      - name: Set up Node
        uses: actions/setup-node@v7
`,
      `      - parallel:
          - name: Set up Python
            uses: actions/setup-python@v7
          - name: Set up Node
            uses: actions/setup-node@v7
`,
    ],
  ],
};

export const claudeCodePlugins24294 = {
  path: CHECKS_PATH,
  base: `name: PR Require Checks
on:
  pull_request:
jobs:
  select-tests:
    steps:
      - name: Log the API budget at the end
        if: always() && github.event_name != 'merge_group'
        uses: melodic-software/ci-workflows/.github/actions/setup-api-budget@main
  check-plugins:
    steps:
      - name: Install pinned gitleaks
        if: inputs.run-tests == 'true'
        uses: melodic-software/ci-workflows/.github/actions/gitleaks@main
      - name: Verify every git hook stays within its time budget
        if: inputs.run-tests == 'true'
        continue-on-error: true
        run: ./check-git-hook-time-budget.sh
`,
  edits: [
    [
      `      - name: Log the API budget at the end
        if: always() && github.event_name != 'merge_group'
        uses: melodic-software/ci-workflows/.github/actions/setup-api-budget@main
`,
      `      - { name: Log the API budget at the end, if: "always() && github.event_name != 'merge_group'", uses: melodic-software/ci-workflows/.github/actions/setup-api-budget@main }
  check-hook-budget-linux:
    needs: [select-tests]
    if: \${{ !cancelled() && needs.select-tests.result == 'success' && github.event.pull_request.draft != true }}
    permissions: { contents: read }
    steps:
      - uses: actions/checkout@v7
      - name: Install pinned gitleaks
        if: steps.budget_scope.outputs.need_tools == 'true'
        uses: melodic-software/ci-workflows/.github/actions/gitleaks@main
      - name: Verify every git hook stays within its time budget
        if: inputs.run-tests == 'true'
        continue-on-error: true
        run: ./check-git-hook-time-budget.sh
`,
    ],
    [
      `  check-plugins:
    steps:
      - name: Install pinned gitleaks
        if: inputs.run-tests == 'true'
        uses: melodic-software/ci-workflows/.github/actions/gitleaks@main
      - name: Verify every git hook stays within its time budget
        if: inputs.run-tests == 'true'
        continue-on-error: true
        run: ./check-git-hook-time-budget.sh
`,
      `  check-plugins:
    steps:
      - run: ./check-plugins.sh
`,
    ],
  ],
};

export const dotfiles2769 = {
  path: CHECKS_PATH,
  base: `name: PR Require Checks
on:
  pull_request:
jobs:
  check-shell:
    steps:
      - name: Run gitleaks
        id: gitleaks
        run: gitleaks detect
      - name: Run parallel PowerShell ops test suites
        id: pwsh_ops_suites_tests
        continue-on-error: true
        shell: pwsh
        run: ./.github/scripts/run-pwsh-ops-suites.ps1
`,
  edits: [
    [
      `      - name: Run parallel PowerShell ops test suites
        id: pwsh_ops_suites_tests
        continue-on-error: true
        shell: pwsh
        run: ./.github/scripts/run-pwsh-ops-suites.ps1
`,
      `      - parallel:
          - name: Run parallel PowerShell ops test suites
            id: pwsh_ops_suites_tests
            continue-on-error: true
            shell: pwsh
            run: ./.github/scripts/run-pwsh-ops-suites.ps1
`,
    ],
  ],
};

export const provisioning1586 = {
  path: CHECKS_PATH,
  base: `name: PR Require Checks
on:
  pull_request:
jobs:
  test-pester:
    steps:
      - name: Install Pester
        id: pester-install
        if: \${{ success() && steps.module-versions.outcome == 'success' }}
        run: ./install-pester.ps1
      - name: Run the cross-platform Pester suite
        id: pester-linux
        if: \${{ success() && steps.standards.outcome == 'success' && steps.pester-install.outcome == 'success' }}
        run: ./run-pester.ps1
`,
  edits: [
    [
      "steps.module-versions.outcome == 'success' }}",
      "steps.module-versions.outcome == 'success' && steps.pester-cache.outputs.cache-hit != 'true' }}",
    ],
    [
      "steps.pester-install.outcome == 'success' }}",
      "steps.module-versions.outcome == 'success' && steps.pester-install.outcome != 'failure' }}",
    ],
  ],
};

export const standards1884 = {
  path: ".github/workflows/pr-automerge-dependabot-fleet.yml",
  base: `name: PR Automerge Dependabot Fleet
on:
  workflow_dispatch:
    inputs:
      dry-run:
        type: boolean
  schedule:
    - cron: "37 * * * *"
permissions: {}
jobs:
  report-waiting-updates:
    name: Report Waiting Updates
    if: \${{ vars.DEPENDABOT_REVIEW_ENABLED == 'true' && (github.event_name == 'schedule' || !inputs.dry-run) }}
    permissions:
      contents: read
    steps:
      - run: ./report.sh
`,
  edits: [
    [
      `    - cron: "37 * * * *"
`,
      `    - cron: "37 0-13,15-23 * * *"
    - cron: "37 14 * * *"
`,
    ],
    [
      "(github.event_name == 'schedule' || !inputs.dry-run)",
      "(github.event.schedule == '37 14 * * *' || (github.event_name == 'workflow_dispatch' && !inputs.dry-run))",
    ],
  ],
};

export const dotGithub445 = {
  path: CHECKS_PATH,
  base: `name: PR Require Checks
run-name: >-
  \${{ vars.QUEUE_REUSE_ENABLED == 'true' && github.event_name == 'pull_request'
  && format('{0}: {1}', github.sha, github.event.pull_request.title) || '' }}
on:
  pull_request:
    types: [opened, synchronize, reopened]
  schedule:
    - cron: "47 7 * * 1"
jobs:
  validate-schemas:
    name: Validate Schemas
    needs: detect-changes
    if: \${{ !cancelled() && needs.detect-changes.outputs.run-url == '' && !contains(needs.detect-changes.outputs.results, '"schemas":"false"') }}
    steps:
      - uses: actions/checkout@v7
`,
  edits: [
    ["github.event.pull_request.title) || ''", "github.workflow) || ''"],
    ["reopened]", "reopened, ready_for_review]"],
    ['"47 7 * * 1"', '"43 6 * * *"'],
    [
      "!cancelled() && needs.detect-changes.outputs.run-url",
      "!cancelled() && !github.event.pull_request.draft && needs.detect-changes.outputs.run-url",
    ],
    [
      "      - uses: actions/checkout@v7\n",
      `      - uses: actions/checkout@v7
      - name: Set up Node
        uses: melodic-software/ci-workflows/.github/actions/setup-pinned-node@main
        with:
          allow-preinstalled: 'true'
`,
    ],
  ],
};

export const automationConsole262 = {
  path: CHECKS_PATH,
  base: `name: PR Require Checks
on:
  merge_group:
    types: [checks_requested]
  schedule:
    - cron: "47 7 * * 1"
  workflow_dispatch:
jobs:
  check:
    steps:
      - uses: actions/checkout@v7
`,
  edits: [['"47 7 * * 1"', '"47 7 * * 1,3,5"']],
};
