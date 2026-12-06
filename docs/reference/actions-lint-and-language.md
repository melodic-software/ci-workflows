# Linting, Formatting, and Language Actions

Composite actions for linting, formatting, schema validation, change detection, and language toolchains. Back to [ci-workflows README](../../README.md#actions). Each input's meaning and default is documented inline in the action's `inputs:` block.

## Actions

### `markdownlint`

markdownlint-cli2 over the repo's markdown.
Standards' `.markdownlint-cli2.jsonc` at `standards-ref` (see
`download-standards`) is always the `--config` base, and markdownlint-cli2
reads a caller's own in-tree `.markdownlint-cli2.jsonc` over it: each rule
and top-level option the caller sets wins, and standards' others still apply.
When both standards and the caller's root config declare `overrides`, the
action appends standards' `overrides` after the caller's so standards'
per-path exemptions are preserved while caller overrides still match first.
A non-default `config` path replaces standards' as the base.

### `shellcheck`

ShellCheck over the repo's shell scripts
(installs a pinned, checksum-verified binary). Its default discovery remains
tracked `*.sh`/`*.bash`; `extra-globs` adds tracked extensionless inputs as
newline-delimited Git pathspecs, with optional `extra-exclude-codes` scoped
only to that extra lane so ordinary scripts keep the stricter result.
`files` takes an explicit list instead, one path per line or space-separated,
and **wins over `paths`**: no discovery runs, and ShellCheck sees exactly the
listed paths that still exist and end in `.sh` or `.bash`. A deleted or
non-shell path in the list is skipped rather than failing the action, so a
raw diff can be handed over unfiltered; a non-blank list that keeps nothing
prints a notice and exits 0; a blank list (the default) leaves behavior
exactly as it was. `exclude` still applies, and `extra-globs` matches are
narrowed to the same list. See [Diff-scoping the ShellCheck
lane](#diff-scoping-the-shellcheck-lane).

### `shfmt`

shfmt formatting check over the repo's shell
scripts, driven by the caller's `.editorconfig` (installs a pinned,
checksum-verified binary).

### `psscriptanalyzer`

PSScriptAnalyzer over the repo's PowerShell,
via the bundled `Invoke-Pssa.ps1`. Each file is analyzed exactly once and any
analyzer or rule error fails closed. `PSUseCorrectCasing` remains disabled
while the upstream [runspace-affinity defect][pssa-1708] is open; retrying a
crashing rule is not a quality gate.

### `editorconfig-checker`

editorconfig-checker validation of tracked
files against the repo's `.editorconfig`.

### `typos`

`typos` spell-check over source. Standards'
`_typos.toml` at `standards-ref` (see `download-standards`) is always the
`--config`, and typos discovers a caller's own root `_typos.toml` and merges
it in: its words, identifiers, ignore patterns and excludes add to
standards', and on a key both set, standards' value wins. A non-default
`config` path replaces standards' as the `--config`.

### `check-jsonschema`

check-jsonschema validation of JSON/YAML
against one schema per call (call once per schema group).

### `check-graphql-operations`

validates the GraphQL operations
in the caller's tracked JS, shell, workflow and Python files under `paths`
(default `.github`) against GitHub's public schema, which this repository
owns as `schemas/github/schema.docs.graphql.gz`; `check.cjs`'s header states
what it extracts. Sites it cannot read (an interpolated field, a shorthand
query, `query=@file`, a request site with no extracted operation) fail
unless the caller's `allowlist` file lists each file's count with a reason;
`exclude <prefix> <reason>` rows skip paths whose operations go to another
GraphQL API. graphql installs from this repository's root lockfile. This
repository checks its own `.github/` in
`.github/scripts/check-graphql-operations.test.cjs`. Refresh the schema with
`gzip -9 -n` over <https://docs.github.com/public/fpt/schema.docs.graphql>
when an operation needs a newer field.

### `detect-changes`

decides which CI lanes a pull request's
changed files make relevant, so a caller can skip lanes at JOB level and
stop paying for runs a change cannot affect. Checkout-free: the PR file
listing comes from the API, and caller-named filter groups match it with
root-anchored gitignore rules across many named groups. One `results` JSON
output maps each group to `"true"`/`"false"` strings; every operational
fault (non-PR event, API failure, a listing at the 3,000-file API cap)
fails OPEN to `"true"`, while unhonorable pattern syntax (`!`, `?`, `+`)
and malformed group config are hard errors even on fallback runs. The
required-check interplay is load-bearing: gate each lane job with
`!cancelled() && fromJSON(needs.detect-changes.outputs.results || '{}')['<group>']
!= 'false'` (never `== 'true'` — an unset output must run the lane, not
skip it), keep aggregating through the always-running `ci-status` gateway
with `treat-skipped-as: pass` (a job-level skip reports `skipped`, which
branch protection counts as success under the single required check), add
the detection job itself to the `ci-status` `needs` list so a broken
filter config goes red instead of riding fail-open to green indefinitely,
and never reach for workflow-level `on.<event>.paths` on a workflow whose
check is required — a path-skipped workflow leaves that check Pending
forever. Filter conservatively: include `.github/**` in every group so CI
changes re-run everything, and leave content-agnostic lanes (spell-check,
secret scan, editorconfig, link integrity, and kin) ungated — any file can
carry the defect they gate on. This repo's own `pr-require-checks.yml` `changes` job is
the reference wiring.

### `lychee-offline`

lychee `--offline` link/anchor
reference-integrity over the repo's docs (deterministic; no network for the
check itself). Standards' canonical `lychee.toml` at `standards-ref` (see
`download-standards`) is always read first, and a caller's own root
`lychee.toml` is merged over it, so the caller's file holds only its
additions and changes. A non-default `config` path is read alone, a complete
override. The contract is standards' `components/lychee/README.md`.

### `ruff`

Ruff lint + format-check over the repo's Python
(via `uvx`; emits `--output-format=github` annotations).

### `pyright`

Pyright strict, warnings-as-errors type-check over
the repo's Python (via `uvx`).

### `biome`

Biome lint + format-check over the repo's JS/TS
(via `npx`; `biome ci --error-on-warnings`, emits `--reporter=github`
annotations).

### `dotnet-build`

builds .NET projects with Roslyn analyzers and
code-style enforced as warnings-as-errors (the analysis owner: code-quality
`CAxxxx`, code-style `IDExxxx`, nullable, and compiler warnings). Restores in
NuGet locked mode by default: a committed `packages.lock.json` that drifted
from the project dependencies fails with `NU1004` instead of silently
re-resolving (a no-op for repos without lock-file usage).

### `dotnet-format`

verifies the C# formatting the build does not
own: whitespace/layout via `dotnet format whitespace --verify-no-changes`, and
using-directive organization via `dotnet format style --diagnostics IDE0055
--verify-no-changes` (the build-time analyzers own code-style and code-quality,
so none of the three lanes double-report).

### Diff-scoping the ShellCheck lane

ShellCheck over a whole repository is a fixed cost that grows with the corpus
and not with the change: on a 766-file tree it measured 111 s per pull request
even after the batched fan-out. The `files` input exists so a caller can pay
that cost only for the files a pull request actually touched. It takes a list,
not search roots, and it wins over `paths`.

The caller computes the list. This repository's `detect-changes` action
publishes only its `results` object, a per-filter-group `"true"`/`"false"` map,
so there is no changed-file output to feed in; the list comes from git:

```yaml
- name: List the shell scripts to check
  id: changed_shell
  env:
    BASE_REF: ${{ github.base_ref }}
  run: |
    changed="$(git diff --name-only --diff-filter=d "origin/$BASE_REF...HEAD")"
    # An .shellcheckrc edit changes what every file is judged against, so it
    # widens the list back to the whole tracked corpus rather than scoping.
    if grep -qxF '.shellcheckrc' <<<"$changed"; then
      list="$(git ls-files -- '*.sh' '*.bash')"
    else
      list="$(grep -E '\.(sh|bash)$' <<<"$changed" || true)"
    fi
    {
      echo 'files<<CHANGED_SHELL'
      echo "$list"
      echo CHANGED_SHELL
    } >>"$GITHUB_OUTPUT"

- name: Lint shell scripts
  if: steps.changed_shell.outputs.files != ''
  uses: melodic-software/ci-workflows/.github/actions/shellcheck@<sha>
  with:
    files: ${{ steps.changed_shell.outputs.files }}
```

That step needs the base commit present, so it belongs after a checkout deep
enough to resolve `origin/$BASE_REF` (a `fetch-depth: 0` checkout, or the
caller's own base-fetch step).

The widening branch is not decoration. Once the step is gated on a non-empty
list, an empty list means "skip", so a pull request that edits only
`.shellcheckrc` would otherwise skip ShellCheck altogether: it changes no file
ending in `.sh` or `.bash` while changing what every such file is judged
against. Widening it back to the whole tracked corpus inside the same step
keeps the gate and the fallback compatible. The equivalent widening for a
sourced library is the caller's to name, because the composite cannot see which
scripts source what; a repository whose libraries carry no `.sh` extension
should add them to the same condition.

**The `if:` is load-bearing, and the reason is worth stating.** An empty list
and an unset input are the same empty string once YAML has rendered them, so
they are not distinguishable inside the action: a diff that touched no shell
script produces an empty output, `files` arrives blank, and the action falls
back to `paths` and scans the whole repository. That fallback is the safe
direction rather than the useless one, because a caller whose list computation
breaks or silently returns nothing gets a full scan rather than a green no-op,
but on the ordinary "this pull request changed no shell scripts" path it throws
away the whole saving. Gating the step on a non-empty list is what turns that
case into a skip. The notice-and-exit-0 path is therefore not this one: it is
reached when the list is non-blank and every entry in it is deleted or is not a
shell script, which is what a caller that hands over a raw unfiltered diff
produces.

**The fail-closed caveat is the caller's to answer, not this action's.** A
diff-scoped run only checks the files in the list, and some changes invalidate
findings in files that are not in it: an edit to `.shellcheckrc` changes what
every file is judged against, and an edit to a sourced library changes what its
sourcing scripts resolve. The action cannot see that, because all it receives
is the list. A caller that diff-scopes therefore has to widen back to the
whole repository when the diff touches those inputs, and it has to keep a
whole-repository run somewhere else, on `push` to the default branch or on a
schedule, so a gap is caught within a day rather than at the next unrelated
change.

[pssa-1708]: https://github.com/PowerShell/PSScriptAnalyzer/issues/1708
