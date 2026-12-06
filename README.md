# ci-workflows

Reusable, configurable CI **execution** for the melodic-software org: composite
actions that install and run each code-quality tool, plus the runner scripts
they bundle.

Consumed by reference from a consumer job, never copied:

```yaml
jobs:
  markdown:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@<sha>
      - uses: melodic-software/ci-workflows/.github/actions/markdownlint@<sha>
```

This repo is public, so its actions and reusable workflows are consumable by any
repository — public or private, in or out of the org — with no access
configuration and no PAT. The runner fetches the referenced action directly, and
an action's bundled script is reached via `$GITHUB_ACTION_PATH` without any
checkout of this repo. (Public is required because a public consumer such as
`melodic-software/claude-code-plugins` can only `uses:` public repos.)

## Contents

- [Contract](#contract)
- [Versioning](#versioning)
- [Actions](#actions)
- [Reusable workflows](#reusable-workflows)
- [Claude lanes — shared consumption contract](#claude-lanes--shared-consumption-contract)
- [Triage: fleet-wide single-workflow failure spikes](#triage-fleet-wide-single-workflow-failure-spikes)
- [Policy ownership and action inputs](#policy-ownership-and-action-inputs)

## Contract

- **Configurable, not forkable.** Each action exposes typed `inputs` with
  global-standard defaults. Consumers override repo-specific scope (globs,
  paths, tool versions, config location) through inputs — never by editing the
  action.
- **First-party consumers reference reusable workflows at `@main` and actions
  at a full commit SHA.** A reusable-workflow change merged here reaches every
  melodic-software consumer on its next run, inside workflows that hold the
  consumer's secrets. The org Actions policy requires every action, this
  repository's included, to be pinned to a full-length commit SHA, while
  "Reusable workflows can still be referenced by tag"
  ([Disabling or limiting GitHub Actions for your organization][org-actions-policy]),
  so an action change reaches a consumer when it moves its pin. Third-party
  actions stay pinned by full commit SHA.
  For the third-party actions a consumer lets Dependabot track,
  Dependabot updates only `uses:` SHAs — the tool versions
  pinned in each action's `version:`/`analyzer-version:` input default (and the
  checksum-verified install URLs) have no package manifest it can track, so
  bumping one is a reviewed pull request in this repository.
- **Each consumer aggregates locally.** One action runs one tool inside a
  consumer job. The required-check contract is a single check named `CI Status`,
  produced by a thin gateway job (`ci-status`) the consumer keeps local so the required-check
  name stays un-nested. The gateway `needs:` the lane jobs and fails if any
  failed or was cancelled. Whether a skipped lane passes is the consumer's
  policy via the `ci-status` action's `treat-skipped-as` input — see that
  action below for when a skip must block rather than pass.
- **A cancelled `ci-status` run can block the merge.** A newer successful
  `ci-status` normally supersedes an older red one (see `record-pending` and
  `rerun-contract-only-siblings` below). A run cancelled by concurrency, in a
  separate workflow run from the later successful one, was observed to leave a
  failed same-named check that kept the merge blocked, and re-running did not
  clear it. Pushing a new commit (an empty signed commit is enough) did.
- **`CI Status` cannot be forged by a second job.** A pull request carrying a
  real failing `ci-status` and a forged passing one (on `pull_request` and
  `merge_group`) stayed out of the merge queue: every check run with the
  required name must pass (verified in
  [pr-pipeline-sandbox#42](https://github.com/melodic-software/pr-pipeline-sandbox/pull/42),
  closed unmerged). Editing the real emitter itself is defended by standards
  sync verification and owned callers.
- **Code outside this repository loads the lane logic only through
  [`run-claude-cli/contract.cjs`](.github/actions/run-claude-cli/contract.cjs).**
  It re-exports the launcher, classifier and credential-chain functions such
  consumers read, and
  [`contract-files.txt`](.github/actions/run-claude-cli/contract-files.txt)
  beside it lists every file it requires, one path per line, ready to fetch or
  to pass as `sparse-checkout` with `sparse-checkout-cone-mode: false`. Every
  other `.cjs` file is internal.

## Versioning

Every tag is full SemVer (`vX.Y.Z`), cut by `release-tag.yml`'s manual
`workflow_dispatch` (patch/minor/major). No first-party consumer references a tag
([Contract](#contract)), so a release is a changelog marker, not a step a change
needs before it reaches a consumer. A consumer outside melodic-software that
wants a fixed version pins a full commit SHA, which GitHub calls "the safest
option for stability and security" ([Reuse workflows][reuse-workflows]).

**No floating major tag (`v1`).** GitHub's action-release guidance recommends
"keeping major (`v1`) and minor (`v1.1`) tags current to the latest
appropriate commit" so a consumer written as `uses: owner/action@v1` keeps
receiving non-breaking updates automatically
([Releasing and maintaining actions][releasing-actions]). That guidance is
scoped to actions consumed by a floating tag resolved at Actions runtime, and
its own reusable-workflow reference page makes no equivalent recommendation.
First-party consumers already float reusable workflows on `@main` and pin
actions to a full commit SHA, so a moving major tag would be a ref that no
consumer reads. Declined, not deferred.

**`v0.x` carries no stability guarantee.** Per SemVer's own terms, "Major
version zero (0.y.z) is for initial development. Anything MAY change at any
time. The public API SHOULD NOT be considered stable" ([SemVer, item
4][semver]). This repository is on the `v0.x` line: a release may
still ship a change a post-1.0 line would have to treat as its own
minor/patch distinction. Committing to `v1.0.0` — SemVer's "defines the public
API" milestone ([SemVer, item 5][semver]) — is a deliberate, separate decision
this document defers rather than resolves; nothing here should be read as an
implicit 1.0 commitment or a timeline toward one.

**A caller's ref does not cascade.** A SHA pin proves only that the one referenced file's bytes are
fixed at that commit; GitHub resolves a reusable workflow's own nested calls
to further reusable workflows or actions independently, at their own `{ref}`
([Reusing workflow configurations][reusing-workflow-configurations]). GitHub's
docs do not call this out directly, but it follows structurally from that
per-reference resolution model, and it is exactly the gap reported in a
[community discussion][nested-pin-discussion] about a workflow whose nested
composite actions kept tracking a branch after the caller pinned the calling
workflow file to a commit. This repository closes that gap on its own side,
not the consumer's: every external reference its own actions and workflows
make — third-party actions such as `astral-sh/setup-uv`,
`anthropics/claude-code-action`, and `peter-evans/create-pull-request` — is
itself pinned to a full commit SHA with a trailing `# vX.Y.Z` comment.
A bump reaches every `@main` caller on
merge, so only patch and minor bumps of the standards `dependabot-policy`
publishers (`actions/*`, `github/*`, `anthropics/*`) are queued without a
person, by `pr-automerge-dependabot-queue.yml`; any other bump waits for a
person. A consumer's reference to this repository is only as trustworthy as
this repository's own pins one level down, and this repository keeps that chain closed rather than asking every
consumer to audit it.

## Actions

Each input's meaning and default is documented inline in the action's `inputs:` block. Detailed behavior, defaults, and caller caveats live in focused reference spokes:

| Reference spoke | Actions and topics covered |
| --- | --- |
| [Linting, formatting, and language actions](docs/reference/actions-lint-and-language.md) | `markdownlint`, `shellcheck`, `shfmt`, `psscriptanalyzer`, `editorconfig-checker`, `typos`, `check-jsonschema`, `check-graphql-operations`, `detect-changes`, `lychee-offline`, `ruff`, `pyright`, `biome`, `dotnet-build`, `dotnet-format`, and diff-scoping ShellCheck |
| [Security, supply-chain, and standards guard actions](docs/reference/actions-security-and-guards.md) | `bump-versions`, `report-failure-issue`, `check-dependabot-policy`, `verify-pulumi-deploy-policy`, `gitleaks`, `actionlint`, `verify-actions-lock`, `zizmor`, `check-markdown-references`, `check-exec-bit`, `check-action-filename`, `check-machine-paths`, `check-comment-markers`, `check-comment-lint`, `check-line-endings`, `download-standards`, `check-workflow-naming`, `scan-upload`, and the single-implementation guard rule |
| [PR status and required-checks actions](docs/reference/actions-pr-checks.md) | `pr-require-checks/aggregate-results`, `pr-require-checks/check-contract`, `pr-require-checks/report-ci-status` |
| [Claude lane and runtime helper actions](docs/reference/actions-claude-and-factory.md) | `run-claude-cli`, `apply-claude-managed-settings`, `install-subprocess-isolation`, `report-api-budget`, `resolve-branch-tip`, `setup-pinned-node`, `check-key-credit`, `select-model-credential`, `upload-lane-transcript` |

## Reusable workflows

Hosted workflow defaults use explicit GA operating-system generations (`ubuntu-24.04` and `windows-2025`) instead of moving `*-latest` aliases. Full inputs, caller examples, and operational contracts live in [docs/reference/reusable-workflows.md](docs/reference/reusable-workflows.md):

| Workflow | Purpose |
| --- | --- |
| [`factory-checks.yml`](docs/reference/reusable-workflows.md#factory-checksyml) | Consolidated one-job factory checks driven by `.factory.json` and `detect-changes` |
| [`intake-label-needs-triage.yml`](docs/reference/reusable-workflows.md#intake-label-needs-triageyml) | Labels new issues `needs-triage` for human-first intake |
| [`maintenance-check-links-online.yml`](docs/reference/reusable-workflows.md#maintenance-check-links-onlineyml) | Scheduled online link audit via lychee with issue reporting |
| [`pr-automerge-dependabot.yml`](docs/reference/reusable-workflows.md#pr-automerge-dependabotyml) | Policy-gated Dependabot auto-merge approval and arming |
| [`pr-automerge-dependabot-queue.yml`](docs/reference/reusable-workflows.md#pr-automerge-dependabot-queueyml) | Scheduled queue drain for Dependabot PRs after cooldown |
| [`maintenance-bump-pinned-versions.yml`](docs/reference/reusable-workflows.md#maintenance-bump-pinned-versionsyml) | Scheduled PR opener for pinned binary versions |
| [`maintenance-sync-standards.yml`](docs/reference/reusable-workflows.md#maintenance-sync-standardsyml) | Syncs standards-owned managed files into consuming repositories |
| [`pr-audit-workflows.yml`](docs/reference/reusable-workflows.md#pr-audit-workflowsyml) | Native `zizmor` static security audit over `.github/workflows` |
| [`pr-scan-dependencies.yml`](docs/reference/reusable-workflows.md#pr-scan-dependenciesyml) | Native checksum- and SLSA-verified `osv-scanner` dependency scan |

## Claude lanes — shared consumption contract

The lane-outcome record in `report-lane-outcome`'s annotations is a public
contract: [docs/lane-outcome.md](docs/lane-outcome.md).

### `factory-pr-pipeline.yml`

`factory-pr-pipeline.yml` is the unified reusable PR pipeline (`code-review`,
`security-review`, `merge-risk`, optional `spec-verify` and `unblock`, plus
optional `merge` via `factory-pr-pipeline-merge.yml`), configured declaratively
per repository through `.factory.json` (`schemas/factory.v1.schema.json`).
Every Claude lane runs isolated under `_agent-leg.yml` / `run-claude-cli` with
explicit caller `runner` routing, skips draft and fork PRs, and stays advisory
to required `CI Status` per org ADR 0011.

## Triage: fleet-wide single-workflow failure spikes

Before attributing a sudden, fleet-wide spike of failures in one reusable
workflow to infrastructure flake, check that reusable's commit history and its
job's runner routing (`runs-on:`, and which managed label the caller passes)
first. A recent change that shells out to a CLI (`gh`,
`jq`, …) combined with a routing change that moved callers onto a runner image
without that CLI produces exactly this signature: many unrelated repos failing
the same check at once, often with a low-level exit code rather than an
application-level error.

The signature to look for is `exit 127: gh: command not found` from a `run:`
step that calls `gh` on a runner image without the gh CLI.
`actions/github-script` runs on the action's own bundled Node runtime and has
no runner-image tooling dependency.

## Policy ownership and action inputs

Reusable rulesets are authored in
[`melodic-software/standards`](https://github.com/melodic-software/standards).
Consumers receive them through a tool-native package/reference or as managed
files at the tool's normal root path. Config-driven actions default to those
root paths and fail clearly when a required file is absent; an explicit input
can select a repository-owned config where the tool supports customization.

Comment hygiene is the intentional CI-only exception: its default policy ships
inside the action and is resolved through `$GITHUB_ACTION_PATH`, so consumers do
not need another repository file. `patterns-file` accepts a complete replacement
for repositories with a genuinely different policy. The small configs under
`fixtures/` exist only to exercise action and CI-check contracts; they are not
mirrors of the standards catalog.

**Standards-owned policy files.** `check-dependabot-policy`, `bump-versions`,
`pr-automerge-dependabot.yml` and its queue (`automerge-dependabot`'s gate),
and `maintenance-bump-pinned-versions.yml` read
`components/dependabot-policy/policy.json` or
`components/trusted-actors/trusted-actors.json` only from
`melodic-software/standards` at the one commit `download-standards` resolves,
and only when the repository's `docs/conventions/source-control.yaml` names
`melodic-software/standards` as its `standards_repository` (`named.sh`).
A synced copy is never read.
With no standards repository named, or the file unreadable, each fails closed;
its entry says which commit's `source-control.yaml` it reads and what failing
closed means for it.

[nested-pin-discussion]: https://github.com/orgs/community/discussions/70237
[org-actions-policy]: https://docs.github.com/en/organizations/managing-organization-settings/disabling-or-limiting-github-actions-for-your-organization
[releasing-actions]: https://docs.github.com/en/actions/creating-actions/releasing-and-maintaining-actions
[reuse-workflows]: https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows
[reusing-workflow-configurations]: https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations
[semver]: https://semver.org/
