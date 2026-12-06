# Security, Supply-Chain, and Standards Guard Actions

Composite actions for security auditing, dependency policy, version bumping, leak scanning, and standards-backed repository guards. Back to [ci-workflows README](../../README.md#actions). Each input's meaning and default is documented inline in the action's `inputs:` block.

## Actions

### `bump-versions`

moves a repository's release pins to the newest
release past its cooldown, as declared in a policy file (per-tool source,
verification and pins; a pin in a file yq cannot parse is addressed by a regex
with one capture group that must match one line). The cooldown days per change
class (`own`, `patch`, `minor`, `major`) come from the org update policy, the
standards `dependabot-policy` `cooldownDays`: standards' own
`components/dependabot-policy/policy.json` at `standards-ref` (see
[Policy ownership](../../README.md#policy-ownership-and-action-inputs)). A
policy file that still sets `cooldownDays` keeps its own values; otherwise a
repository that names no standards repository, or a standards policy that
cannot be read, fails `prepare` rather than assume a cooldown. Below 1.0 a minor move is class `major` (as the
Dependabot gate treats it), and `line: major` then keeps the minor number. A
bump holding any major move opens its pull request without auto-merge, so a
person reviews it. `command: prepare` resolves
and verifies under the caller's read-only token and sets `prepared-count`; when that
is above zero the caller mints an App token and calls `command: publish`, which
commits through the API so GitHub signs it, opens or updates each pull request on
`version-bump/<tool or group>` and arms auto-merge; `command: summary` writes the
per-tool measurement and fails on any failed tool. `results.json` under `out` is the
measurement artifact for the caller to upload with its own retention. Verification
beyond the release's own checksums: GPG, npm, NuGet, PSGallery, Go module proxy,
Microsoft .NET `releases-index.json` (`dotnet-channel`) and CPython registry integrity, GitHub
attestations against a pinned signer workflow and source commit (optionally an OCI
image, with the release's JSON manifest as the source of the new values), and an MSI's
Authenticode publisher under a pinned root (`osslsigncode: 'true'`). `afterBump`
commands in the policy run from the repository root after the pins are rewritten and
read the bump from `VERSION_BUMP_READY`.

### `report-failure-issue`

keeps one open issue per failing
thing, identified by a hidden HTML-comment body marker (`<!-- report-failure-issue: <id> -->`,
from `marker`, defaulting to `key`, with fallback to an already-open unmarked legacy issue titled `key`):
a failed run opens it (using `title`, defaulting to `key`) or comments on it,
and the next passing run closes it. Callers pass `failed` from the job they
judge and grant `issues: write`; a marker belongs only to runs that judge the
whole thing it names.

### `check-dependabot-policy`

checks a repository's
`.github/dependabot.yml` against the org update policy, standards' own
`components/dependabot-policy/policy.json` at `standards-ref` (see
[Policy ownership](../../README.md#policy-ownership-and-action-inputs)); the check fails
closed with exit 2. It runs the standards `dependabot-policy` analyzer's
rules (schedule, cooldown floor, groups, open-pull-request cap, disabling
ignores, the `.github/dependabot-policy.json` exceptions) plus two that
analyzer does not: `cooldown.semver-major-days`, when set, is at least the
`major` class, and every `cooldown.exclude` entry is in the policy's
`fastTrack` list for the entry's ecosystem (plus `fastTrack.own` for
`github-actions`; a subset passes). `default-days` is held at or above the
`patch` class by the existing floor, which the policy requires to equal it.
An exception that waives `cooldown` waives both. The schemas are standards'
with one change: they accept any `schemaVersion` from 2 up and ignore
unknown top-level, `fastTrack` and `autoMerge` keys, so a later standards
release cannot fail every consumer. The runtime (ajv, yaml) installs from
the action's own lockfile, which Dependabot tracks. A consumer runs it as a
step of a lane its `ci-status` aggregates; no repository runs it yet.

### `verify-pulumi-deploy-policy`

verifies the complete Pulumi personal
[OIDC allow-policy][pulumi-oidc] set against the org-wide `pulumi-oidc-policies`
exact-claim contract, then [exports stack state][pulumi-stack-export] without
plaintext secrets and classifies reviewed operational resource URNs as existing
or first-apply. The organization's Pulumi IaC repositories call it after OIDC
authentication and before minting a broad deployment credential.
[Its README](../../.github/actions/verify-pulumi-deploy-policy/README.md) states the
contract rules and how to change a repository's emitted subject.

### `gitleaks`

gitleaks secret scan over a directory or local
Git history against a caller-supplied config. Git mode requires a valid,
non-shallow local worktree or repository (`fetch-depth: 0`) and always passes
an explicit revision set: the `log-opts` input, or by default the pull
request's own commits (`<base.sha>..HEAD`, failing closed when that range is
empty) on pull request events, every locally present ref (`--all`) on
`schedule` and `workflow_dispatch`, and `HEAD` otherwise. Hidden, unadvertised,
or unfetched remote refs are absent locally and cannot be scanned. The action installs a
pinned, checksum-verified binary,
unconditionally redacts secret values, validates requested reports, and fails
closed on missing, malformed, or operationally incomplete results.

### `actionlint`

actionlint over the repo's GitHub Actions
workflow files. It installs the checksum-pinned
[kjanat/actionlint](https://github.com/kjanat/actionlint) fork, which accepts
`$/` refs and `concurrency.queue` and turns on its
[cache safety policies](https://github.com/kjanat/actionlint/blob/08bb2c4f0d039744455b87aef1c647fb8b66d37b/docs/checks.md#cache-policies)
by default, and the canonical checksum-pinned ShellCheck release
installed explicitly so embedded shell validation is identical on hosted and
self-hosted workers.

### `verify-actions-lock`

offline structural verifier for
`.github/workflows/actions.lock` (`v0.0.3`), backed by
`.github/scripts/verify-actions-lock.cjs` and `.github/scripts/workflow-yaml.cjs`
with zero network access and zero npm installs. In default auto-detecting
mode it skips cleanly when `actions.lock` is absent; when present, it checks
that every workflow onboarded in `actions.lock` exists on disk, matches its
step-level external `uses:` (including nested `parallel:` blocks and `$/`
composites), records valid `sha1-<40>`, `owner_id`, and `repo_id` metadata
matching any pinned SHA ref, and has no orphaned dependencies — without
failing on un-onboarded workflows or `./` local action refs. It accepts a
single leading `---` document marker and fails closed on constructs outside
the `workflow-yaml.cjs` YAML subset (anchors, aliases, merge keys, explicit
tags, and multi-document markers). Strict inputs (`require-all-workflows`,
`allow-local-actions: 'false'`, `require-lockfile`) enforce whole-repo
coverage.

### `zizmor`

the one zizmor implementation, behind
`pr-audit-workflows.yml` and the standards daily sweep. Its `version` and
`sha256` input defaults are the only zizmor pin; the version-bump engine
moves them after checking the release's build attestation. It downloads the
release, verifies its committed SHA-256 before extraction, runs it natively
without Docker or a container, checks the reported version, and runs one
`--format=json-v1` audit (`persona`, default `regular`, also accepting `pedantic` or `auditor`; online audits on, the token
passed to zizmor alone). Every finding at any severity prints as
`::error file=<path>,line=<n>,title=zizmor <rule> (<severity>)::<description> <docs link>`,
so it reaches the job log even past the runner's ten-annotation cap, and
`fail-on-severity` (default `low`) gates on zizmor's own exit code. When the
online audits fail with HTTP 429, a 5xx, a refused or timed-out TCP
connect, or a connection closed with no response, after zizmor's own retries, it reruns once offline and passes, at
threshold, with an `::error title=zizmor online audits not run::` line naming
the cause and the three online-only audits that report at persona `regular`;
401, every 403 (zizmor surfaces no rate-limit signal), DNS, TLS and any other
error fail. `degraded-fails: true`
fails a degraded run instead, for a caller that must have the online audits;
`pr-audit-workflows.yml` sets it on a pull request from a fork, so only the
caller's own pull requests pass through an outage.
A summary line always prints the finding count, threshold, online or
degraded, and duration. Output `zizmor-path` names the verified binary, and
output `result` (`pass`, `findings`, `degraded` or `error`) says why the run
ended, failed or not, so a caller can tell findings from tool failures. The
ignore-reason check (a `zizmor: ignore[...]` needs text after `]` that is not
only a version or SHA, or a comment-only line directly above) fails the
run, as a `zizmor ignore without a reason` error. `run.test.sh` replays error text captured
from the pinned binary (`fixtures/`, re-recorded with `fixtures/capture.sh`)
and re-proves each zizmor behavior it relies on against that binary and a
local HTTPS stand-in for GitHub, so a pin move that changes one fails there;
the `Zizmor Fleet Check` job in `pr-require-checks.yml` runs the action over
every public caller of `pr-audit-workflows.yml` at its own `paths` whenever
the action changes.

### `check-markdown-references`

resolves `file.md` "Anchor" prose
citations against each cited file's headings and bold lead-ins (dependency-free
awk); pairs with `lychee-offline`, which covers link/fragment targets.

### `check-exec-bit`

verifies every tracked shebang file carries git
index mode 100755, so executable scripts keep their bit on checkout.

### `check-action-filename`

rejects any tracked
`action.yaml` (GitHub also accepts this spelling, but every lane here globs
`action.yml` only); repo-wide, not scoped to `.github/actions/`.

### `check-machine-paths`

rejects machine-specific absolute /
user-home paths in tracked files (portable placeholders allowed).

### `check-comment-markers`

scans comments for deferred-work markers
(TODO/FIXME/HACK/XXX) and tracker references against its bundled organization
policy, with an optional complete caller replacement. See [Guard actions are
the only implementation](#guard-actions-are-the-only-implementation).

### `check-comment-lint`

re-runs the code-tidying comment lint
over a pull request's diff, so a commit that skipped the git hook (a web
edit, a bot, a clone without lefthook) is judged too. It resolves
`melodic-software/claude-code-plugins` `main` to one commit per run and
sparse-checks out `plugins/code-tidying` anonymously, the code the lefthook
remote runs, then fetches the change, its base and enough history for their
merge base in a step of its own: the `token` input is in that step's
environment only, and the lint runs in the next step, whose processes never
held it.
`comment-lint-ci.sh --level` reads the repository's own `comment_lint` at the
merge base: `off` ends the step in seconds, and `report` or `block` installs
the hash-pinned pygments into a virtual environment and runs the lint.
`factory-checks.yml` and `pr-run-checks-go.yml` run it behind a `comment-lint`
input, default `true`, before any step that runs the pull request's code;
the repository's comment settings stay the switch.
Needs a Linux runner with python3 and its venv module; pygments installs
from the pin in the lint commit's own `.github/requirements-ci.txt`.

### `check-line-endings`

detects index-level line-ending drift via
git's clean filter, driven by the caller's `.gitattributes` (read-only).

### `download-standards`

resolves a ref of
`melodic-software/standards` (`ref`, default `main`; a full SHA is taken as
given) to one commit with an anonymous `git ls-remote`, writes it to the step
summary and the `sha` output, and checks that commit out read-only: a depth-1
anonymous fetch into `$RUNNER_TEMP`, outside the workspace, with no remote or
credential stored (`path` output; `checkout: 'false'` resolves only). A job
resolves a branch once, so every reader in the job sees one commit; pass
`sha` to the other jobs of a run, as their `ref` or a reader's
`standards-ref`, so the run sees one too. The composites whose config is
synced from standards fall back to the standards file through this action's
`lib.sh` when the caller has no copy at the default path, and keep the
caller's copy when it has one: `gitleaks` (`.gitleaks.toml`),
`editorconfig-checker` (`.editorconfig-checker.json`), `shellcheck`
(`.shellcheckrc`) and `actionlint` (`.github/actionlint.yaml`).
`check-dependabot-policy`, `bump-versions`, and `automerge-dependabot`'s gate and
queue read standards-owned policy files from
this action's checkout under the rule in
[Policy ownership](../../README.md#policy-ownership-and-action-inputs). `lychee-offline`
(`lychee.toml`), `typos` (`_typos.toml`) and `markdownlint`
(`.markdownlint-cli2.jsonc`) instead always read the standards file through
this action's `checkout.sh` and merge the caller's own into it with the
tool's native layering. Each takes a `standards-ref` input, default `main`.

### `check-workflow-naming`

runs the standards
[`github-actions-conventions`][gh-actions-conventions] naming-lint over
workflow file names, workflow `name:` values, job ids and composite action
directories. Like `check-managed-files`, it checks out
`melodic-software/standards` at `standards-ref` (default `main`; pin a full
SHA to freeze the vocabulary), installs the component's locked dependencies
with the Node version standards pins, and runs the analyzer from that
checkout, so the vocabulary and analyzer stay authored in standards. `mode`
defaults to `enforcing`, which fails the step on any blocking finding;
`advisory` reports every finding as a warning and passes. `root` selects the
tree to check and `repository` the identity used for repository-scoped
exemptions. Findings go to the log and the step summary rather than
annotations, because GitHub shows only ten annotations per step.

### `scan-upload`

the step before every lane artifact upload:
runs claude-code-plugins' `lib/publish-gate.mjs` `scanLeak` over each file
the upload would send and sets `clean` only when none is withheld, writing a
block's rule, path and line (never the match) to the job summary. The gate
is the caller's `gate-path`, a copy it trusts such as its default-branch
checkout, else claude-code-plugins' default-branch tip fetched at scan time;
`hide-trace-ids` keeps OpenTelemetry trace ids from reading as an R2 key
(its `action.yml` and `scan.cjs` state the rules).

### Guard actions are the only implementation

`check-markdown-references`, `check-exec-bit`, `check-machine-paths` and
`check-comment-markers` are the only implementation of their guards
([standards ADR-0009](https://github.com/melodic-software/standards/blob/main/docs/adr/0009-delete-local-lane-guards-drivers.md)).
To run one locally, run its script from a ci-workflows checkout with the
action's inputs as upper-case environment variables, for example
`bash <ci-workflows-checkout>/.github/actions/check-exec-bit/check-exec-bit.sh`;
a repository that lists this repository's `lefthook-remote.yml` as a lefthook
remote runs `check-exec-bit.sh` on each commit's staged files and parses each
staged `.yml`/`.yaml` file with `yq` (without `yq` on `PATH` it prints a note
and skips that parse);
`check-comment-markers` runs `scan-tree.sh` and needs `PATTERNS_FILE` set to
its bundled `comment-hygiene-patterns.sh`.
The bundled `comment-hygiene-patterns.sh` and `machine-path-patterns.sh` are
synced from the standards `comment-hygiene` and `path-detection` components;
change a pattern there, a driver here.

[gh-actions-conventions]: https://github.com/melodic-software/standards/blob/main/components/github-actions-conventions/README.md
[pulumi-oidc]: https://www.pulumi.com/docs/administration/access-identity/oidc-issuers/
[pulumi-stack-export]: https://www.pulumi.com/docs/iac/cli/commands/pulumi_stack_export/
