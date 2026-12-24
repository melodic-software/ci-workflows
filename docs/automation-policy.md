# Automation Policy

Authoritative runtime policy for `melodic-software/ci-workflows` autonomous repository capabilities. All enforcement logic lives deterministically in `packages/automation-core`; workflows act only as thin caller and runner bindings.

## 1. What a run may write

The capabilities below each operate within one set of bounded effects:

| Autonomy Class | Permitted Effects | Capabilities |
| --- | --- | --- |
| Zero-LLM Deterministic | Control, gates, checks, metrics, merge | `verify-trigger`, `run-checks`, `admit-work-items`, `analyze-telemetry`, `merge-pull-request` |
| Read-Only AI Critique & Analysis | Structured JSON diagnostics and sticky PR comments | `review-pull-request`, `explore`, `research`, `scan-architecture`, `run-mutation-tests` |
| Isolated-Patch Scoped Writes | Patch export in sandbox with control-plane verified commit; issue labels and comments for `triage-work-item` | `triage-work-item`, `implement-work-item`, `unblock-pull-request`, `simplify-code`, `tidy-code` |

Agent execution jobs run without write repository tokens. An agent reads text outsiders can write, such as issue bodies and the release notes a Dependabot pull request body quotes, and one steered by that text must not be able to push, merge, close or comment. Only control-plane jobs on a hosted runner role mint short-lived scoped tokens via OIDC (`request-lane-token`) and apply validated patches through `publish-verified-commit` (enforcing symlink, binary, and restricted CI/config path guards, and scanning the change for secrets and machine-specific paths). The stale-base sync merges the base branch, or the merge group's base commit after a queue ejection, through GitHub's merges endpoint. That merge does not pass these guards, so a workflow change already on that side reaches the pull request branch unchecked. This is accepted: the change comes from the base side, not from this run's agent patch.

The job that posts an unblock escalation takes the hold status and reason from the agent's output, which may have been steered by untrusted text. A false reason can only hold the pull request. The agent may instead name one of five causes outside the pull request, which leaves the hold label off. That claim counts only while a check is failing, and only from a run that succeeded and exported no edit. A run that fails twice on one commit also leaves the label off when a usage limit, a refused token or an overloaded provider stopped both runs, again only while a check is failing. Neither changes a check, so a red required check still blocks the merge. The failing check may also be one that no ruleset requires, such as an AI review, or one that failed only in the merge queue. Then nothing from this job holds the pull request: every required check, also in the merge queue, must still pass, and automatic merging still needs a passing review of the current commit, but a person can merge without that review. The text is sanitized before it is posted (HTML comments and mentions are neutralized), and the hidden markers later runs read are added separately from the job's own values, so agent text cannot forge one.

## 2. Monotonic Policy Ratchets

`check-policy-ratchets` runs the ratchet engine in `components/policy-ratchets` of `melodic-software/standards`. The defaults are in its `policy.json`; `checks.ratchets` in `automation.json` needs only the values that differ. The ratchets keep code health metrics from getting worse than the base branch (`mode: auto`), or fail on every finding (`mode: enforcing`):

- **Context Budgets (`contextBudgetsKb`)**: Caps in KB on `AGENTS.md`, progressive-disclosure spokes, and prompts. `validate:prompts` separately caps each prompt manifest's `maxBytes` at `3072`.
- **Workflow Hygiene (`maxInlineRunLines`, `maxInlineScriptLines`)**: Bounds multi-line shell and `actions/github-script` blocks so CI logic lives in tested modules.
- **Complexity & Structure (`maxParams`, `noDeepParentTraversal`)**: Caps parameter counts and bans `3+` level `../` parent traversals.
- **Test Integrity (`cantFailTests`)**: Flags zero-assertion, tautological, conditional-only, mock-only oracle, and focused `.only` test patterns across TS/JS, Python, C#, Go, Bash, and PowerShell.
- **BiDi & UTF-8 Safety (`bidiUnicode`)**: Enforces all 10 hidden/BiDi codepoint rules and fatal UTF-8 validation while skipping verified binary paths and configured `bidiUnicodeExclude` globs.
- **Mutation Reporting (Advisory Only)**: Diff-scoped surviving mutant counts (`evaluateDiffMutationReport`) are surfaced as advisory diagnostics and NEVER enforced via numeric percentage kill-rate thresholds.

When a base branch is set (the pull request base, or the merge group base on `merge_group`), `check-policy-ratchets` reads `checks.ratchets` and the enforcement mode (`checks.runChecks.policyRatchetsMode`, else `checks.ratchets.mode`) from that branch's revision, probing the explicit `config-path` and then the default paths there, and blocks on findings under either the base or the head settings, so editing `automation.json` can tighten a change's limits and mode but not loosen them. The shipped-defaults floor uses the base's mode. A base with no config file uses the shipped defaults. A base config with invalid JSON or invalid ratchet settings also uses the shipped defaults, plus a warning naming the file, so a pull request that repairs it can merge. An unresolvable base ref, an unreadable config blob, a config that is not a regular file, or an invalid ratchet setting in the change fails the check. Without a base branch (push or schedule runs) the working-tree config applies. The `config-source` output names the revision used. The guarantee holds only where edits to `.github/workflows` are gated: on `pull_request` the change can edit the calling workflow, including its `config-path` and `base-ref` inputs. Callers should also re-run checks when a pull request's base changes (`pull_request` `edited` with `changes.base`) or require a merge queue, since a check that passed against a looser base stays green after retargeting.

## 3. Configuration Contract (`automation.json`)

Repository behavior is configured through a validated JSON document (`schemas/v1/automation.schema.json`). Config discovery resolves in deterministic order:

1. Explicit `config-path` workflow input
2. `automation.json`
3. `.github/automation.json`

When an explicit `config-path` names a file that does not exist, the first probed file that exists is used and enforced on top of the shipped defaults, in the working tree and at the base branch alike. With no `config-path`, or the default `automation.json`, the probed file alone applies, as in `resolve-run-checks-options`.

**Model Routing & Verifier Floors:**

- Zero `fast`-tier default routing profiles exist anywhere in configuration defaults.
- `levels.json` in `.github/actions/run-automation-core` names the model of each level. The standards sync delivers it.
- A `capabilityTier` in `automation.json` below the default level of its stage has no effect. A `model` there replaces the level.

**Files the checks leave out:** `checks.runChecks` takes `typosExclude` (globs in gitignore syntax, where a later `!glob` puts files back), `editorconfigExclude` (regular expressions), and `typosPaths` (what `typos` reads, `.` by default; a path the checkout lacks is skipped with a notice, and the check fails when none exists). Each is one string with spaces between entries. An exclusion is for files that must keep their exact content, such as vendored sources. To clear a finding, correct the file.

A static-analysis tool that reads single files (not `osv-scanner`, `golangci` or `knip`) takes `exclude` under `checks.staticAnalysis.tools`: `"tombi": { "exclude": [{ "glob": ".chezmoiexternal.toml", "reason": "a Go template, not TOML" }] }`. Globs start at the repository root, and `**/` matches any depth. Each run prints the glob, the reason and how many files it left out.

**Checks that are off:** a check that is off says why: `"typos": { "enabled": false, "reason": "<category>: <why>: <link to the evidence>" }` in `checks.runChecks`. A static-analysis tool takes the same two keys under its name in `checks.staticAnalysis.tools`, beside its other settings. The categories `outside-limit`, `false-positive` and `owner-keep` are those of [`code-quality.md`](https://github.com/melodic-software/standards/blob/main/standards/review/code-quality.md) in `melodic-software/standards`. Plain `false` still works, and `run-checks` prints a warning for it. A check that finds no files of its kind passes by itself, so it needs no setting.

**Runs without a change:** on `schedule` and `workflow_dispatch`, `osv-scanner` in `auto` mode fails on any finding, and the comment lint judges the whole repository. It fails above `checks.runChecks.commentLintMaxFindings`. When that is unset it only lists its findings, unless the repository sets `commentLintScope` to `repo`: then any finding fails.

**Configuration schemas:** `run-checks` always validates `automation.json` against `schemas/v1/automation.schema.json`, and `.github/dependabot.yml` when it exists. It also loads `automation.json` as the automation lanes do, because the loader has rules that the schema does not, such as `workAdmission.highWater` not being lower than `lowWater`. No setting turns this off. `checkJsonschemaFiles` is only for other files.

**Runner policy:** `run-checks` runs the runner policy of `melodic-software/standards` in every private repository and in any repository with `.github/runner-policy.json`, when a file under `.github`, an action or `automation.json` changes. It reads the workflows and the repository's own `.github/actions`, and checks what they pass to and read from shared workflows and actions. It fails on a finding, and no setting turns it off. The content of `.github/runner-policy.json` is not read.

**Pull request contract:** `PR Check Contract` checks the title, the labels and the body of a pull request. `checks.prContract` on the base branch configures it. `titleMode: "off"` leaves the title unchecked, and `linkageMode: "off"` leaves the body unread. `holdLabel` and `doNotMergeLabel` name the blocking labels. The title rule comes from the first of these that sets one: `types`; the `pr_title_pattern` or `subject_pattern` of the repository's `docs/conventions/source-control.yaml`; the commit convention of `melodic-software/standards`. A pattern in the form of that convention gives the allowed types; any other pattern is the whole rule for a title. The value `Conventional Commits` means the organization's convention.

**Owner approval:** the same check fails while a pull request changes something that waits for the owner: rulesets, tokens, the review policy, the merge gate or the settings of the automation lanes. `.github/actions/pr-require-checks/check-owner-approval/owner-paths.json` lists the paths and the `automation.json` settings. `checks.prContract.ownerApprovalPaths` adds paths for one repository and cannot remove any. In `melodic-software/ci-workflows` the list of the base branch counts too, so a pull request cannot shorten the list that judges it. A repository that is not public keeps its paths there, because the shared list is public. An entry for a folder ends with `/**`. The config loader refuses an entry that can match no file, and it takes a last part without a dot or `*` for a folder; write `Dockerfile*` for such a file. It cannot see that `src/My.App` is a folder, so end such an entry with `/**` too.

- **To approve:** an administrator of the repository submits a review on the current head commit, then someone re-runs the job. The review is "Approve", or on their own pull request, where GitHub [allows no approval](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/approving-a-pull-request-with-required-reviews), a "Comment" with `/owner-approve` as its first line. A new commit, an edit of that comment, or a later "Request changes" ends the approval.
- **Unblock lane:** no round starts on a pull request that only waits for the owner. `collect-unblock-context` runs `check-owner-approval` itself with the lists of the base branch, so no text of the pull request counts. Then `PR Check Contract` is not a check to repair, because no commit can add an approval. If GitHub gives no answer, this counts as waiting. Another failed check, a merge conflict or an open review thread still starts a round. The commit of that round ends an earlier approval, and the comment of the lane names the commit that the owner has to approve.
- **Other automation that pushes:** the Dependabot queue, the version bump and the standards sync refresh their own pull requests. That ends an approval too, and only the red check says so: it names the new commit.
- **When `melodic-software/standards` moves or deletes a listed path:** the step "Test that every owner path of standards matches a file" turns red here, on every pull request that runs the contract tests. Correct `owner-paths.json` in one pull request, which waits for the owner. Until it is merged, the files at their new place do not wait.
- **When the form of `owner-paths.json` changes:** the new code reads the list of the base branch, which still has the old form. `owner-approval.jq` has to accept both forms for one merge, and the old form goes in a later pull request. Otherwise the check stops with "the list of owner paths could not be read", and an approval does not help.
- **Limit:** the check cannot tell the owner from an agent that uses the owner's login. Only the organization's audit log [shows whether a token was used](https://docs.github.com/en/enterprise-cloud@latest/admin/monitoring-activity-in-your-enterprise/reviewing-audit-logs-for-your-enterprise/identifying-audit-log-events-performed-by-an-access-token). The check stops mistakes; it is not a security boundary. Until a ruleset requires the workflow, a pull request can also edit the workflow that calls the check, and in `melodic-software/ci-workflows` the script that reads the list.

**Workflow audit:** `run-zizmor: true` is the one input a caller needs. It runs zizmor over the whole repository, checks that `actions.lock` is present and fresh when a workflow step uses an external action, validates the workflow files against their schema, and checks shared-workflow calls, concurrency and naming against the policies of `melodic-software/standards`. `checks.runChecks.workflowPolicies` sets the mode of those three policies: `enforcing` (the default) fails on findings, `advisory` lists them and passes. The runner policy fails in both modes where the paragraph above applies. New callers use this instead of `pr-audit-workflows.yml`.

### A change cannot loosen its own checks

On `pull_request` and `merge_group`, `resolve-run-checks-options` also reads `automation.json` from the tip of the base branch and applies the stricter side of each setting:

- A check runs if either side enables it, and the stricter of the two modes applies.
- An exclusion counts only when both sides list it. A `:(exclude)` path also counts when it lies inside a folder the base excludes, so it can be narrowed at once. A file glob can be added but not removed. A `!glob` in `typosExclude` counts when either side lists it. Entries of a tool's `exclude` are compared by `glob`; when the base branch has no config file, the change's own entries apply.
- The comment-lint ceiling can only fall. The comment-lint scope, the JSON schema, the zizmor paths and the managed-files ref come from the base.
- The ceilings and modes in `.github/static-analysis-ratchets.json` also take the stricter side.
- A check the base leaves off takes all its settings from the change that turns it on.
- A check found from a config file, such as `tsc` from `tsconfig.json`, stops when a change removes that file, even if the code it reads stays. The run prints a notice. A check the base enables by name keeps running.

A base with no config file counts as the shipped defaults. An invalid base setting counts as its shipped default, and a base file that is not a JSON object counts as the shipped defaults throughout; both print a warning. The run fails when the base branch cannot be fetched or its config is not a regular file. Without a base branch (push or schedule runs) the working-tree config applies alone. The run prints a notice naming each setting it kept.

The settings files that `shellcheck`, `actionlint`, `gitleaks`, `editorconfig-checker` and `psscriptanalyzer` read, such as `.shellcheckrc`, follow the same rule in every workflow that uses those actions. When a pull request or merge group edits, adds or removes one, the check runs twice and both runs must pass: first with the file as it is on the base branch, then with the file of the change. When the base branch has no such file, the first run uses the one from `melodic-software/standards`. An edit that both loosens a rule and adds code that needs it fails the first run, so merge the edit alone first. The edit alone also fails when the base branch does not pass its own settings, for example after a tool update; correct the code, or use the tool's ignore comment, instead. When the first run fails, the second does not start. The check fails when the base version cannot be read. A run that is not a pull request or merge group uses the file in the checkout alone. `.editorconfig`, `.gitleaksignore` and ignore comments in the code are not settings files in this sense: the change's own version applies.

The static-analysis tools treat their configuration in one of two ways:

- `ast-grep`, `hadolint` and `yamllint` read their rules only from `melodic-software/standards`. A configuration in the checked repository has no effect.
- `ruff`, `biome`, `ty`, `tombi`, `vulture`, `osv-scanner` and `knip` read the repository's own configuration. When a change edits, adds or removes it, the tool runs with the version of the change and again with the version, exclusions and limits of the base branch, and a finding in either run blocks. The second run does not count findings that the unchanged base branch already has, so an edit that only loosens a rule can merge alone, such as an `osv-scanner.toml` entry for an advisory without a fix. For `ruff` and `ty` it uses the higher Python version of the two sides. An exclusion can therefore move between that configuration and `automation.json` in one change. When the tool also fails on the unchanged base branch, only the version of the change applies, with a warning, so a broken configuration can be repaired. For `knip`, an entry that names a file without wildcards or ranges applies at once, and an edited `knip.ts` or `knip.js` fails: move its settings to `knip.json`.

`run-checks` skips a check when no changed file matches its group in `.github/actions/detect-changes/default-filters.txt`. The caller's `filters` can add patterns to a group but not narrow it, and a check with no group always runs. A caller that points a check at files its group does not cover, for example with `markdownExtraGlobs`, adds those files to the group. The comment lint, line cap and policy ratchets ignore the caller's `filters` too, since each picks its own files.

The limits in section 2 apply here too: `options-json` in the calling workflow still overrides both sides, and a change can edit that workflow. A check that passed against a looser base stays green after the pull request is retargeted, unless the caller re-runs on `edited` or uses a merge queue.

To change a setting that is held, merge that edit alone first: it is judged by the old setting and applies from the next change.

- Moving an excluded file: add the new exclusion and keep the old one, then move the file, then remove the old one.
- Narrowing any other exclusion: keep the broad entry beside the narrow one, then remove it.
- Deleting the files that `check-jsonschema` validates: switch it off, then delete them.

### A change must work for every current caller

Callers follow `@main`, so a merge here is live at once. When a workflow or `action.yml` changes, `check-workflow-call-surface.cjs` compares it with the callers on `main`: this repository, the templates in `melodic-software/standards`, and every public repository. It fails when the change stops one: a permission the calling job does not grant (nested calls included), an input, secret, output, file or required check that is gone, a new required input or secret, or a value of the wrong type. It also fails when a caller cannot be read. Make the change work for old callers first, then update the callers, then remove the old way.

The log here is public, so the check does not read private repositories. It compares the change with two public lists in `components/runner-policy/policy.json` of `melodic-software/standards` instead: `approvedReusableWorkflowContracts` for shared workflows and `approvedActionContracts` for shared actions. The runner policy keeps the lists complete: in a private repository, a call that they do not cover fails. When that file is the caller named in a finding, first search the repositories you can read for the call, and change them. Then remove the name from the list. Then remove it here.

When the schemas or the configuration loader change, `check-caller-settings.ts` reads the `automation.json` of every public repository twice: with the schema validator that the required check of `melodic-software/standards` runs, given the schema files of the change instead of those on `main`, and with the loader of the change. It fails when the validator cannot use the schema or a repository has a setting that the change refuses. It does not compare with `main`, so a repository whose settings are already broken there also stops the change: repair that repository first. If the validator needs an update for a new schema form, merge that in `melodic-software/standards` first. Settings of private repositories are not read, for the same reason as above.

Not covered: option names inside `options-json`, changes in what a check does, and three cases that only a private repository can have: an input that some callers leave out becomes required, an output of a shared workflow goes, or a call was merged past a failed check.

### When a check itself is broken

1. Fix the check where it lives: this repository for an action, `melodic-software/standards` for its rules. Callers on `@main` use the fix on their next run.
2. If the fix must wait, merge an `automation.json` edit that turns the check off, alone. This works while the check still passes on that edit.
3. If the check fails on every change, that edit included, ask an organization owner to merge the fix or the edit past `ci-status`. Only an owner may do this, and each use needs a break-glass issue within 24 hours (github-iac ADR 0018).

Turn the check back on once it is fixed. Loosening the caller workflow, raising a limit or adding an exclusion does not repair a check.

## 4. Kill Switches, Runners, and Secrets

All lane execution obeys single-source switch precedence in `standards/components/configuration-switches/switches.json` and caller contracts in `standards/components/runner-policy/policy.json`:

- **Kill Switches**: `AUTOMATION_LANES_ENABLED` (org) and `AUTOMATION_LANES_REPO_ENABLED` (repo) fail closed when disabled. Per-lane opt-out variables halt execution cleanly without failing checks (`request-lane-token` treats HTTP 403 `kill-switch` as a clean skip). `recover-red-main.yml` also stops cleanly when the default branch's `automation.json` sets `capabilities.recover-red-main.enabled` to `false`; a missing value counts as enabled.
- **Runner Roles**: Each job names a role, never a machine, and a caller passes no runner. github-iac maps a role to a machine in one organization variable per role, which only private repositories can read. Everywhere else the variable is empty and the job uses its role's free fallback (`ubuntu-slim` for `LIGHT` and `HOSTED_LIGHT`, `ubuntu-24.04` for `BUILD`, `AGENT`, and `HOSTED_BUILD`).

  | Role | Use it for |
  | --- | --- |
  | `LIGHT` | Short checks and planning, 15 minutes or less |
  | `BUILD` | Longer or heavier work, and containers |
  | `AGENT` | Model agents. It may hold model keys, but no other secret |
  | `HOSTED_LIGHT` | Short jobs that hold a credential |
  | `HOSTED_BUILD` | Longer jobs that hold a credential, and containers |

  - Write `runs-on: ${{ vars.RUNNER_ROLE_LIGHT || 'ubuntu-slim' }}` for `LIGHT` / `HOSTED_LIGHT` or `runs-on: ${{ vars.RUNNER_ROLE_BUILD || 'ubuntu-24.04' }}` for `BUILD` / `AGENT` / `HOSTED_BUILD`. A public repository's platform checks keep literal labels such as `windows-2025`.
  - `LIGHT`, `BUILD` and `AGENT` may move to another provider, so they hold no write permission except `issues` and `pull-requests`, no stored secret and, apart from `AGENT`, no deployment environment. The hosted roles are for GitHub-hosted runners only. The organization variable is the default, and a repository variable of the same name overrides it. In a repository that is not public, `check-runner-roles` refuses a value for them that is not a GitHub-hosted Ubuntu label.
  - `run-checks.yml` runs its jobs on `LIGHT`. A repository whose shared checks need a larger machine or containers passes `runner-role: BUILD`.
  - `run-checks` enforces this on every run in this organization (`check-runner-roles`). A repository of another owner does not receive the role variables, so the check skips it. In a repository that is not public it also fails when a role variable is missing or a hosted role leaves GitHub.
- **Zero-LLM Strictness**: `admit-work-items.yml` and `analyze-telemetry.yml` accept zero model credentials (`allowedSecrets: {}`) and perform zero reasoning calls.
- **Subscription First**: Agent stages consume subscription OAuth credentials (`CLAUDE_CODE_OAUTH_TOKEN`) or BYO `AGENT_CREDENTIAL` first; a metered Claude API key activates only when `METERED_API_KEYS_ENABLED` is `true`. A metered Claude run without an active API key uses the subscription token it was passed.

## 5. Artifact Retention & Presentation

- Ephemeral intra-run handoff artifacts (context, structured output, patch, partition, receipt, and handoff payloads) use explicit `retention-days: 1`; single-file JSON/patch/JSONL artifacts whose consumers use `actions/download-artifact` v8 upload with `archive: false`.
- Cross-run OTel trace artifacts (`automation-otel-*`) and sealed transcripts (`lane-transcript-*`) use explicit `retention-days: 7` (zipped for downstream consumers); incremental review cache artifacts (`automation-review-state-*`) use `retention-days: 14`.
- `analyze-telemetry.yml` `telemetry-summary.v1.json`, checkpoints/watermarks, and audit reports use explicit `retention-days: 30`.
- All PR briefings (`shared/presentation/`) stay within `40` lines (`Summary`, `Fix`, `Verification`, `Related`).
- Sticky bot updates carry canonical `<!-- automation-<capability> -->` HTML markers, collapsible `<details>` blocks (collapsed on clean/pass, expanded on failure or human action), and zero unescaped `@mentions` or em-dashes.

## 6. Advisory Clone & Duplication Sensor (D8)

`packages/automation-core/src/capabilities/code-tidying/clone-sensor.ts` provides a pure normalized-token duplicate block detector calibrated for `< 10%` false positives:

- Normalizes identifiers and literals while preserving keywords, operators, and control-flow structure.
- Enforces minimum block mass (`minTokens >= 50`, `minLines >= 6`) and excludes test suites, fixtures, generated code, lockfiles, and pure import/type boilerplate.
- Outputs strictly **advisory** candidate pairs fed as context into `tidy-code.yml` Loop 3 maintenance — never used as a blocking PR check.
