# Reusable Workflows

Reusable `workflow_call` workflows for consolidated CI checks, intake triage, Dependabot automation, security scanning, and standards sync. Back to [ci-workflows README](../../README.md#reusable-workflows).

## Reusable workflows

Hosted workflow defaults use explicit GA operating-system generations
(`ubuntu-24.04` and `windows-2025`) instead of moving `*-latest` aliases. This
keeps hosted/self-hosted parity reviews tied to a declared image contract while
GitHub continues the normal weekly patching of each hosted image generation.

### `factory-checks.yml`

the consolidated factory checks workflow: **one job, one runner spin-up**,
`detect-changes` once, then every content-agnostic composite as a step, configured
by `.factory.json` (`config-path`, default `.factory.json`) and caller `filters`.
Required inputs: `runner` (no default; a hosted default would silently bill a
private caller's pool) and `filters` (`detect-changes` filter groups). Supports
the check toggles (`typos`, `gitleaks`, `editorconfig`, `markdown`, `shellcheck`,
`actionlint`, `exec-bit`, `machine-specific-paths`, `eol-renormalize`,
`comment-hygiene`, `comment-lint`, `lychee-offline`, `check-jsonschema`),
exclude inputs, and `markdown-extra-globs` (default empty; appends extra
markdownlint-cli2 globs after `**/*.md` via `read -a`):

```yaml
markdown-extra-globs: dot_claude/CLAUDE.md.tmpl dot_codex/AGENTS.md.tmpl .chezmoitemplates/agent-instructions-shared
```

```yaml
jobs:
  pr-run-checks:
    permissions:
      contents: read
      pull-requests: read
    uses: melodic-software/ci-workflows/.github/workflows/factory-checks.yml@main
    with:
      runner: ubuntu-24.04
      filters: |
        markdown:
          .github/**
          **/*.md
```

### `intake-label-needs-triage.yml`

applies a configured floor label
(default bare `needs-triage`, not a priority value) to an issue opened or reopened with no
label matching a configured prefix (default `priority:`). **Non-gating**:
never fails a PR or blocks a merge; it only guarantees new issues don't
silently drop out of the triage queue for lack of a label. The guard is a
label-**set** membership check (any label starting with `label-prefix`), not
a title/body content match, so an explicit priority label at creation always
wins. It reads the org Priority issue field first (`priority-field-id`, empty
turns this off) and skips an issue with a value there. It reads the issue's
live labels, not the event payload, and also
skips an issue carrying `human-label` (default `needs-human`; set it to the
lane's `escalation-label`), so a run that lands after the intake-triage
lane does not re-add the floor it removed. A reopened issue that still
carries `human-label` stays without the floor. A rate-limited call waits
once and retries, as `pr-require-checks/gh-api.sh` does, with up to 10
minutes of waits per run; a limit it cannot wait out fails the job with the
reset time. The job ends with the job token's `api-calls` and `api-budget`
notices.
**Fail-closed on a missing label**: the raw add-labels endpoint
auto-creates an unknown label name instead of failing, so this workflow
first calls `GET /repos/{owner}/{repo}/labels/{name}` and hard-fails the job
if that 404s, rather than ever letting a bare, undefined label get created.
Label taxonomy stays github-iac-managed; this workflow only applies an
existing label. The caller owns the trigger and **must**
include `reopened` alongside `opened` so an issue reopened after its tier
was cleared re-acquires the floor:

```yaml
on:
  issues:
    types: [opened, reopened]
permissions: {}
jobs:
  issue-triage-label:
    permissions:
      issues: write
    uses: melodic-software/ci-workflows/.github/workflows/intake-label-needs-triage.yml@main
```

Loop-safe by construction: adding a label emits `issues.labeled`, never
`opened`/`reopened`, and an event `GITHUB_TOKEN` authors starts no new
workflow run, except `workflow_dispatch`/`repository_dispatch` and the
`pull_request` runs of a pull request it opens or updates, which wait for
approval ([GitHub][trigger-from-workflow]), so this cannot re-trigger
itself. Idempotent: a re-run is a no-op once the target label or any other
tier-prefixed label is present. A human triager assigning a real tier after this workflow ran is
expected to remove the floor label as part of that transition — this
workflow only guarantees a floor and does not police tier assignment.

### `maintenance-check-links-online.yml`

the weekly online
link check: lychee with the network on over the caller's Markdown, reading
standards' canonical `lychee.toml` with the caller's own merged over it (as
in the offline lane) and `.lycheeignore`. The report goes to the job summary and a broken link fails
the job red. The 429 and 5xx responses the config accepts are listed in the
summary without failing the job, and so are timeouts when the config sets
`accept_timeouts` (otherwise a timeout fails it). It opens no issue and posts
no comment; instead each run that checked links uploads its broken links as
a JSON artifact kept three days, and the `dead-links-artifact` and
`dead-links-count` outputs name it and count its URLs, so the caller, or a
workflow on `workflow_run`, can route them. It holds only the
`GITHUB_TOKEN`, which cannot read another private repository, so lychee
never reports a link into one as OK. **Opt-in by repository property**: a
`schedule` run reads the caller's `opt-in-property` (default
`link-check-online`, an org `true_false` custom property) and skips unless it
is `true`; any other event, `workflow_dispatch` included, always runs, so a
repository shows a green dispatched run before the property turns its
schedule on. A property read that errors fails red. Required input: `runner`.
Optional: `config`, `globs`, `extra-args` (lychee-action evaluates its args
in a shell, so single-quote each regex), `lychee-version`, `timeout-minutes`.
Exceptions are exact-URL `.lycheeignore` entries with a dated reason; the
built-in per-host pacing flags do not stop every runner 429. Keep it out of
`ci-status`. The caller owns the trigger and picks a cron minute and day no
other opted-in repository uses (the standards sync delivers each opted-in
repository its own caller):

```yaml
on:
  schedule:
    - cron: "37 11 * * 2"
  workflow_dispatch:
permissions: {}
jobs:
  check-links:
    permissions:
      contents: read
    uses: melodic-software/ci-workflows/.github/workflows/maintenance-check-links-online.yml@main
    with:
      runner: ubuntu-24.04
```

### `pr-automerge-dependabot.yml`

arms squash auto-merge on a
Dependabot pull request, so GitHub merges it once `CI Status` and every other
required check pass. It never merges directly. All gates must hold: the PR
author and the event sender are account id `49699333` (dependabot[bot]);
fetch-metadata succeeded; every update is `github_actions` or, unless the
caller passes `package-auto-merge: false`, `npm_and_yarn`, `pip`, `uv` or
`nuget` (docker, dotnet-sdk and other ecosystems stay manual); every GitHub
Actions dependency name matches a glob in the allowlist (an input that is
not a JSON array of non-empty strings arms nothing). The allowlist is the
caller's `publisher-allowlist` JSON array (default
`["actions/*","github/*","anthropics/*"]`, mirroring standards
`dependabot-policy` `autoMerge`), except that at the default it is the
standards policy's `tier: auto` publishers plus its `fastTrack`
`github-actions` and `own` globs (`melodic-software/*`). The policy is
standards' own `components/dependabot-policy/policy.json` at one resolved
commit, gated on the pull request's base commit's
`docs/conventions/source-control.yaml` (read through the contents API, so the
pull request cannot change it; see
[Policy ownership](../../README.md#policy-ownership-and-action-inputs)), and naming no
standards repository arms nothing. Whatever the input, the policy also
narrows: its `autoMerge.ecosystems` bound the ecosystems armed, and its
`autoMerge.reviewOnly` dependencies for this repository are never armed. A
policy that cannot be read or parsed arms nothing. No
package name is in the caller's
`review-only-dependencies` JSON array (its `autoMerge.reviewOnly` entries);
every update is semver patch or minor, and a version below 1.0 keeps its
minor component unless its name matches the standards policy's `fastTrack`
`own` globs (the organization's own releases); the metadata names exactly the updates and versions the
title or the body's `Updates` lines name; and every commit, head included, has author `49699333`, committer web-flow
(`19864447`) and a signature verified with reason `valid`. A
skipped PR that was armed earlier is disarmed. The gate lives in the
`automerge-dependabot` composite (`gate.cjs`). A `GITHUB_TOKEN` arm never
enters a merge queue, so a repository whose default branch requires one
queues these PRs with an App token on a schedule instead, as
`pr-automerge-dependabot-queue.yml` does here. A repository that adopts it
records it as the merge authority for Dependabot PRs. A repository where a
merge can lead to a deploy passes `package-auto-merge: false`. A caller that
wants a person on a publisher's bumps, such as a third-party action that
receives its secrets, passes a narrower `publisher-allowlist`. Package
updates have no publisher allowlist, and this workflow does not check a
cooldown. The delay against a malicious patch or minor release lives in each
caller's `.github/dependabot.yml` `cooldown`, and the standards
`dependabot-policy` lint (`cooldownMinimumDays`) requires it. A caller whose
package runs with credentials lists that package in
`review-only-dependencies`. The caller
owns the trigger and concurrency:

```yaml
on:
  pull_request:
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: true
permissions: {}
jobs:
  pr-automerge-dependabot:
    permissions:
      contents: write
      pull-requests: write
    uses: melodic-software/ci-workflows/.github/workflows/pr-automerge-dependabot.yml@main
```

### `pr-automerge-dependabot-queue.yml`

this repository's
own Dependabot merge path, not a reusable. Every 30 minutes and on dispatch,
on main only, it lists the open PRs authored by `49699333`, reads each head
commit's Dependabot metadata, runs the same gate with the reusable's
default inputs, at which the standards dependabot-policy sets the
publishers: standards' own, gated on the checked-out main's
`docs/conventions/source-control.yaml` (see
[Policy ownership](../../README.md#policy-ownership-and-action-inputs); naming none, or an
unreadable policy, queues nothing and disarms what was armed), and
requires a `CI Status` check run that succeeded on the head. Every package
`check-dependabot-policy/package-lock.json` installs, transitive ones
included, is review-only, since consumers run that checker. It then arms each passing PR with the melodic-release App token from
the `plugin-release` environment, at the verified head and with no merge
method, so the merge queue takes it. Out-of-tier PRs are left alone with a
notice, and one armed on an earlier head is disarmed. Arming a PR that changes a workflow file needs the App's
`workflows: write`; without it the run warns
`melodic-release lacks workflows: write` and moves on. No failure fails the
job, and it logs both tokens' `api-calls`.

### `maintenance-bump-pinned-versions.yml`

this repository's
own tool-pin updater, not a reusable. Daily and on dispatch, on main only, it
runs `bump-versions` over `.github/version-bump/policy.yaml`: the tool
versions and release digests the actions and reusable workflows pin outside
Dependabot (the policy lists each pin, and the ones it leaves to a person
with the reason). Each tool is capped at its current major, since a merged
bump reaches every `@main` caller. It opens each bump with the melodic-release
App token from the `plugin-release` environment. The cooldowns come from
standards' own `components/dependabot-policy/policy.json` (see
[Policy ownership](../../README.md#policy-ownership-and-action-inputs)); when it cannot be
read the run fails and bumps nothing.

### `maintenance-sync-standards.yml`

orchestrates exact-file distribution
from the schema-v2 component manifest in `melodic-software/standards`. The
standards checkout validates and materializes its own manifest; this workflow
resolves one immutable standards SHA, then blocks every write lane until a
separate metadata-only credential proves the expected App identity and active
selected-repository installation metadata, and reads two consecutive identical
views of the installation's repositories. It compares them with the full
unfiltered manifest: a target the App cannot reach fails only that target's
sync job, and a selected repository that is not a target is reported as an
over-grant warning without blocking the sync, unless it is the calling
repository (the sync source, where the App opens its re-pin PR), which is
expected access, or the trust root `melodic-software/azure-iac`, which fails
the whole run even as the caller. A caller's `targets` filter
limits materialization only; it never narrows this installation-scope
comparison. After that barrier, the workflow scopes a different GitHub App
token to each target and opens a signed, human-reviewed PR enumerating every
managed source-to-destination mapping. It never writes a downstream receipt
and never copies components declared `locally-owned`; the owner-scoped
attestation token is never passed to checkout or PR mutation. It also arms
GitHub auto-merge (squash) via the same target-scoped token on any sync PR
auto-merge has *never* been armed on — unless the manifest opts that target
out with `automerge: false`. Keying on arming history rather than on PR
creation means a PR opened while a target was opted out is armed once the
opt-out lifts, while a PR someone deliberately disarmed is never overridden.
A rejected arm attempt (for example an already-mergeable PR) is logged and
does not fail the sync. GitHub refuses pushes to a branch whose PR is in a
merge queue, so before checking a target out the workflow runs one GraphQL
check: if an open sync PR is already queued, it records that PR's URL and
`queued` state in the step outputs and summary and exits immediately without
waiting, leaving GitHub's merge queue to land it asynchronously while the next
push to standards main or the weekly reconciliation carries any newer changes.
Otherwise it proceeds immediately and records the created or updated PR URL and
handoff state (`async-auto-merge`, `auto-merge-unarmed`, or `manual-review`) in
the step outputs and summary without waiting for merge completion. When a ruleset on the target applies an
`update` rule to the sync branch, the token cannot change that branch in
place, so whenever the PR step would write it the workflow deletes the branch,
which closes its open sync PR, and the PR step then creates both afresh for
a new review; it never force-updates the branch. A refused delete fails that
target and closes nothing. The step's `branch-operation` output and the job summary record
`replaced`, or `closed` when nothing is left to sync. The two jobs that use
the App secrets run in the caller environment named by `environment` (default `standards-sync`)
with `deployment: false`, so an environment whose deployment-branch policy
allows only the default branch keeps the key out of other branches' runs.
The environment holds secrets named exactly `STANDARDS_SYNC_APP_CLIENT_ID`
and `STANDARDS_SYNC_APP_PRIVATE_KEY`: environment secret names allow only
`[A-Za-z0-9_]`, and a called job's environment secret replaces the passed
secret of the same name. A caller can also pass them under those same names.

### `pr-audit-workflows.yml`

GitHub Actions security/static-analysis lint
with zizmor (dangerous triggers, excessive permissions, template injection),
consumed via `uses:` at job level with `permissions: contents: read`. Its
inputs are `runner`, `paths` and `fail-on-severity` (default `low`); it finds
the zizmor config and runs `$/.github/actions/zizmor` (below), which pins,
verifies and runs the binary, so the reusable passes no version. zizmor
always gets its config by `--config`: the caller's own
(`.github/zizmor.yml` or `.yaml`, or `zizmor.yml` or `.yaml` at the root),
read on a pull request from its base commit, never its head, so a pull
request cannot audit itself under a config it adds or edits; otherwise
`melodic-software/standards`' `.github/zizmor.yml` at one commit resolved
with `download-standards`, where a third-party ref that is not SHA-pinned
is a high finding. A base read that fails other than 404 fails the lane.
`runner` defaults to `ubuntu-24.04` and can consume the caller's governed
managed runner label for eligible private, non-fork calls. There is no
SARIF upload: findings reach readers as error lines in the job log.
When the caller checkout contains `.github/workflows/actions.lock`, the lane
also runs `$/.github/actions/verify-actions-lock` in auto-detecting mode and
blocks on stale, mismatched, or orphaned lockfile entries regardless of
`fail-on-severity`; repositories without `actions.lock` skip that step.
On a private or internal caller (read from `github.event.repository.visibility`,
or, on an event whose payload has none such as `schedule`, from one
`gh api repos/<repository>` read with `github.token`; a public caller skips
it), the lane also runs
`$/.github/actions/check-hosted-runners`, which fails every job that would run
on a GitHub-hosted runner, since those minutes bill. A hosted label is one
starting `ubuntu-`, `windows-`, `macos-` or `xcode-`, the prefixes of the
[GitHub-hosted][gh-hosted-runners] and [macOS larger][gh-larger-runners] runner
labels; a target that includes `self-hosted`, and a runner group with no
labels, pass. `runs-on` is read as a string, a list or a `group`/`labels`
object; `${{ matrix.<key> }}` resolves to the values of the combinations left
after `exclude`, plus `include`, and `${{ inputs.<name> }}` to the caller's
value or the input's defaults and choice options. An input with neither, and
any other expression, anywhere in the target, fails closed. A workflow whose only trigger is `workflow_call` is
audited through each local caller with the inputs that caller passes; a call
to a `melodic-software/ci-workflows` reusable is audited against this
repository's copy of it, and a call to any other repository's reusable is
checked only for its `runner` input. A job keyed `<workflow path>#<job id>`
under `exceptions` in `.github/runner-policy.json` (the standards runner-policy
exception inventory) is exempt when the entry has a non-empty `reason` and
`justification`; an entry without them is itself a finding. On a pull request
the file is read at the base commit, so a pull request cannot exempt its own
job. Annotations read
`::error file=<path>,line=<n>,title=private-hosted-runner::<message>`.
Onboarded workflows and `$/` composites must stay within `workflow-yaml.cjs`'s
YAML subset (a single leading `---` is accepted; YAML anchors, aliases, merge
keys, and explicit tags fail closed). Inputs are documented inline.

### `pr-scan-dependencies.yml`

dependency vulnerability scan with
Google's official native OSV-Scanner v2.5.1 Linux X64 binary. The exact binary,
its provenance, and the SLSA verifier are checksum-pinned; the verifier then
attests the expected Google source repository and exact release tag before the
scanner runs. One native SARIF scan emits escaped GitHub annotations without
retaining or uploading an artifact. **Advisory for findings** (`fail-on-vuln`
off by default); supply-chain, scanner, and invalid-result errors always fail
closed. V2.5.1 scans
supported manifests and lockfiles; .NET `.csproj`/`PackageReference` and
Central Package Management are enabled by default, so the scan covers a .NET
project with or without a committed `packages.lock.json`, which stays the
reproducibility contract `dotnet-build`'s locked-mode restore enforces. An
empty scan warns (advisory) or fails (blocking) unless the caller
declares the repo genuinely dependency-less via `allow-no-lockfiles: true`.
The caller must pass its governed managed runner label through `runner`; the native
lane needs no Docker socket or privileged worker. Inputs are documented inline.
See the [official v2.5.1 release][osv-release-v2-5].

“Enabled by default” is not treated as proof that every MSBuild layout is
covered. Each consumer's verification run must show nonzero package discovery
for its actual `.csproj`/Central Package Management layout; committed lockfiles and
the empty-scan guard remain required until that proof passes. The scanner's
documented exit contract is also enforced: only `0` (clean) and `1`
(findings) can be completed scans, `128` follows the explicit no-packages
policy, and every other code fails closed. Completed exit codes must agree with
a regular, non-symlink SARIF file and its finding count. Workflow-command
properties and messages are escaped before annotations are emitted.

The reviewed pin is machine-readable in `.github/osv-scanner-pin.json` and the
workflow verifies the downloaded asset's checksum, SLSA provenance, source,
release tag, and reported version before scanning. The release download is
accepted only when it matches the reviewed checksum. Nothing rewrites or
auto-merges the pin. Updating requires
release review, official asset/provenance checksum verification, exact source
and tag verification, and a verification run in a consuming repository. See
the [official installation and SLSA
guidance][osv-installation]. Native OSV requires a governed `runner`.

[gh-hosted-runners]: https://docs.github.com/en/actions/reference/runners/github-hosted-runners
[gh-larger-runners]: https://docs.github.com/en/actions/reference/runners/larger-runners
[osv-installation]: https://google.github.io/osv-scanner/installation/
[osv-release-v2-5]: https://github.com/google/osv-scanner/releases/tag/v2.5.1
[trigger-from-workflow]: https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow
