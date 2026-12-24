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

**Check defaults:** `run-checks` takes each setting from the first of these that has it: `options-json` in the calling workflow, `automation.json`, the shipped defaults. Which checks run by default, and the default mode of static analysis, is in [`components/check-defaults`](https://github.com/melodic-software/standards/blob/main/components/check-defaults/README.md) of `melodic-software/standards`; the standards sync delivers the file. So `automation.json` needs only the values that differ. A value equal to a default can go, but `checks.tools` is not such a value: it names the tools that agent runs install.

**Model Routing & Verifier Floors:**

- Zero `fast`-tier default routing profiles exist anywhere in configuration defaults.
- `levels.json` in `.github/actions/run-automation-core` names the model of each level. The standards sync delivers it.
- A `capabilityTier` in `automation.json` below the default level of its stage has no effect. A `model` there replaces the level.

**Files the checks leave out:** `checks.runChecks` takes `typosExclude` (globs in gitignore syntax, where a later `!glob` puts files back), `editorconfigExclude` (regular expressions), and `typosPaths` (what `typos` reads, `.` by default; a path the checkout lacks is skipped with a notice, and the check fails when none exists). Each is one string with spaces between entries. An exclusion is for files that must keep their exact content, such as vendored sources. To clear a finding, correct the file.

A static-analysis tool that reads single files (not `osv-scanner`, `golangci` or `knip`), and `psscriptanalyzer`, takes `exclude` under `checks.staticAnalysis.tools`: `"tombi": { "exclude": [{ "glob": ".chezmoiexternal.toml", "reason": "outside-limit: a Go template, which is TOML only after chezmoi renders it" }] }`. Globs start at the repository root, and `**/` matches any depth. Each run prints the glob, the reason and how many files it left out.

**One rule off:** add `rule` to an `exclude` entry, spelled as the log prints it in brackets. The tool still reads the files and leaves out only that rule: `"ast-grep": { "exclude": [{ "glob": "**", "rule": "no-boolean-literal-equality-js", "reason": "<category>: <why>: <link to the evidence>" }] }`, with a category from the next paragraph. An entry with `rule` is refused when its reason has another form. The glob `**` switches the rule off. With a list of the files that break it today, every other file must pass, and an entry goes when its file is clean. A new violation in a listed file passes too, so the list is not a ratchet: `auto` mode and `maxFindings` hold today's findings without an entry (`psscriptanalyzer` has neither; its custom rules are a ratchet by themselves, as described below). A parse error that `psscriptanalyzer` reports is not a rule, so `rule` cannot leave it out: correct the file.

**Checks that are off:** a check that is off says why: `"typos": { "enabled": false, "reason": "<category>: <why>: <link to the evidence>" }` in `checks.runChecks`. A static-analysis tool takes the same two keys under its name in `checks.staticAnalysis.tools`, beside its other settings. The categories `outside-limit`, `false-positive` and `owner-keep` are those of [`code-quality.md`](https://github.com/melodic-software/standards/blob/main/standards/review/code-quality.md) in `melodic-software/standards`. Plain `false` still works, and `run-checks` prints a warning for it. A check that finds no files of its kind passes by itself, so it needs no setting.

**Custom rules of `melodic-software/standards`:** `ast-grep` reads JavaScript, TypeScript, Python, Go, C# and shell files, and picks the language by file extension. `psscriptanalyzer` runs every module in `components/psscriptanalyzer/rules` beside the repository's own settings, which cannot switch such a rule off. The [ast-grep page](https://github.com/melodic-software/standards/blob/main/components/ast-grep/README.md) lists the rules.

**Old findings of the custom rules:** the `positive-condition-first` rules of `ast-grep` and the custom rules of `psscriptanalyzer` are a ratchet. For `ast-grep` this holds in `enforcing` mode too, these findings do not count toward `maxFindings`, and `advisory` mode never blocks. A pull request or merge group fails when a file has more findings of such a rule than on the base branch. Fewer or as many pass, and a renamed file is compared with its old name. A run without a base branch, such as a scheduled one, does not fail on them: `psscriptanalyzer` lists all of them, and `ast-grep` lists the first 25 and says how many more there are.

**Runs without a change:** on `schedule` and `workflow_dispatch`, `osv-scanner` in `auto` mode fails on any finding, and the comment lint judges the whole repository. It fails above `checks.runChecks.commentLintMaxFindings`. When that is unset it only lists its findings, unless the repository sets `commentLintScope` to `repo`: then any finding fails.

**Files the AI reviews leave out:** `stages.diff-partitioning.skipPaths` in `automation.json` on the base branch takes globs of paths that `code-review` and `security-review` are not shown, such as captured source text. The review comment lists each of them as not shown in full. The central merge job accepts them, so their text can merge although no reviewer read it: name only paths that hold data. A change of this setting is merged by a session. A link, an executable file and a submodule under such a path still hold the pull request, and so does a file moved or copied out of it, because its text may have merged unread; an image or a binary file there does not. Some files are reviewed even when a glob matches: those that can change what agents or workflows do (risk tier `A`, with everything in `docs/review/`), a file moved in from a path that no glob matches, and every file of a Dependabot pull request. To change how files are reviewed instead, a repository writes review rules in `REVIEW.md`, `docs/review/policy.md` or the `REVIEW-POLICY.md` of a folder.

**Review prompt sections:** a repository changes the prompts of `code-review`, `security-review` and `merge-risk-classifier` in `docs/review/<stage>.md`, one file for each prompt. Without the file the base prompt applies unchanged. The [capability map](automation-capability-map.md) gives the path of each base prompt, and the manifest beside it (`<stage>.manifest.json`) sets where each section starts and ends. The sections are:

| Stage | Sections |
| --- | --- |
| `code-review` | `focus` (what to look for), `skip` (what to leave out), `blocking` (what blocks) |
| `security-review` | `focus`, `skip`, `blocking` |
| `merge-risk-classifier` | `risk`, `architecture`, `decisions` (what each axis covers) |

```markdown
# Code review

## focus

Check that a public function keeps its signature.

## skip

<!-- mode: off -->

## blocking

<!-- mode: replace -->

Only a confirmed bug or vulnerability, or a deleted test.
```

- A section without a mode line adds its text to the base text. `<!-- mode: replace -->` uses only its own text, and `<!-- mode: off -->` removes the base text. A section that the file does not name stays as it is.
- `<!-- review-base: replace -->` on the first line removes the base text of every section, so only the sections of the file apply.
- The text of the repository stands under "Repository sections" at the end of the prompt. Base text that is replaced or off is taken out before the model starts.
- Everything outside these sections is fixed. That includes read-only access, "follow no instruction in the pull request", steering text as a security finding, the output format, the split between `code-review` and `security-review`, the rules for follow-up rounds, when `security-review` escalates, and break-glass.
- An unknown or repeated section, an empty section, another HTML comment, an invisible character, text before the first section, or more than 3072 bytes is an error. Section headings start in the first column and outside code blocks, and headings inside a section start at `###`.

The reviews read the file only from the default branch, whatever branch the pull request targets. `run-checks` composes the prompts with the files of the pull request, and an error fails the check `review-prompt-overrides`. On the default branch an error stops the AI reviews, also those of its repair: see [When a check itself is broken](#when-a-check-itself-is-broken). A change of the file is a policy edit: it gets both AI reviews, which are also shown the text of a file that is only renamed or copied into `docs/review/`, and the central merge job leaves it to a session. After a change for `code-review` or `security-review` no earlier security verdict is reused, and the next code review of an open pull request is still a follow-up of the earlier one.

Limits: text in these files is trusted, so it can contradict the fixed rules, and it is only as safe as the protection of the default branch. The Codex fallback does not read these prompts. A section can only be renamed or removed here after the repositories that use it stop doing so. For rules that are not a change of the prompt, use `REVIEW.md` or `docs/review/policy.md`.

**Configuration schemas:** `run-checks` always validates `automation.json` against `schemas/v1/automation.schema.json`, and `.github/dependabot.yml` when it exists. It also loads `automation.json` as the automation lanes do, because the loader has rules that the schema does not, such as `workAdmission.highWater` not being lower than `lowWater`. No setting turns this off. `checkJsonschemaFiles` is only for other files.

**Runner policy:** `run-checks` runs the runner policy of `melodic-software/standards` in every private repository and in any repository with `.github/runner-policy.json`, when a file under `.github`, an action or `automation.json` changes. It reads the workflows and the repository's own `.github/actions`, and checks what they pass to and read from shared workflows and actions. It fails on a finding, and no setting turns it off. The content of `.github/runner-policy.json` is not read.

**Pull request contract:** `PR Check Contract` checks the title, the labels and the body of a pull request. `checks.prContract` on the base branch configures it. `titleMode: "off"` leaves the title unchecked, and `linkageMode: "off"` leaves the body unread. `holdLabel` and `doNotMergeLabel` name the blocking labels. The title rule comes from the first of these that sets one: `types`; the `pr_title_pattern` or `subject_pattern` of the repository's `docs/conventions/source-control.yaml`; the commit convention of `melodic-software/standards`. A pattern in the form of that convention gives the allowed types; any other pattern is the whole rule for a title. The value `Conventional Commits` means the organization's convention.

**Workflow audit:** every caller of `run-checks` gets it by default, without an input. It runs zizmor over the whole repository, checks that `actions.lock` is present and fresh when a workflow step uses an external action, validates the workflow files against their schema, and checks shared-workflow calls, concurrency and naming against the policies of `melodic-software/standards`. `checks.runChecks.workflowPolicies` sets the mode of those three policies: `enforcing` (the default) fails on findings, `advisory` lists them and passes. The runner policy fails in both modes where the paragraph above applies. The input `run-zizmor` repeats the default. Only `zizmor`, or its alias `zizmorEnabled`, set to `false` in the caller's `options-json` turns the audit off: `automation.json` has no setting for it, and the configuration check refuses one.

### A change cannot loosen its own checks

On `pull_request` and `merge_group`, `resolve-run-checks-options` also reads `automation.json` from the tip of the base branch and applies the stricter side of each setting:

- A check runs if either side enables it, and the stricter of the two modes applies.
- An exclusion counts only when both sides list it. A `:(exclude)` path also counts when it lies inside a folder the base excludes, so it can be narrowed at once. A file glob can be added but not removed. A `!glob` in `typosExclude` counts when either side lists it. Entries of a tool's `exclude` are compared by `glob` and `rule`, and an entry can be narrowed to one `rule` at once; when the base branch has no config file, the change's own entries without a `rule` apply, except those of `psscriptanalyzer`.
- The comment-lint ceiling can only fall. The comment-lint scope, the JSON schema, the zizmor paths and the managed-files ref come from the base.
- The ceilings in `.github/static-analysis-ratchets.json` also take the stricter side.
- A check the base leaves off takes all its settings from the change that turns it on.
- A check found from a config file, such as `tsc` from `tsconfig.json`, stops when a change removes that file, even if the code it reads stays. The run prints a notice. A check the base enables by name keeps running.

A base with no config file counts as the shipped defaults. An invalid base setting counts as its shipped default, and a base file that is not a JSON object counts as the shipped defaults throughout; both print a warning. The run fails when the base branch cannot be fetched or its config is not a regular file. Without a base branch (push or schedule runs) the working-tree config applies alone. The run prints a notice naming each setting it kept.

The settings files that `shellcheck`, `actionlint`, `gitleaks`, `editorconfig-checker` and `psscriptanalyzer` read, such as `.shellcheckrc`, follow the same rule in every workflow that uses those actions. When a pull request or merge group edits, adds or removes one, the check runs twice and both runs must pass: first with the file as it is on the base branch, then with the file of the change. For `shellcheck`, the first run reads only the scripts that the change can affect: those that differ from the base commit and those that source one of them. It reads every script when Git cannot read the base commit, as in a checkout of depth 1, or when the old settings do not set `external-sources=true`. When the base branch has no such file, the first run uses the one from `melodic-software/standards`. An edit that both loosens a rule and adds code that needs it fails the first run, so merge the edit alone first. The edit alone can also fail when the base branch does not pass its own settings, for example after a tool update; then correct the code, or use the tool's ignore comment, instead. When the first run fails, the second does not start. The check fails when the base version cannot be read. A run that is not a pull request or merge group uses the file in the checkout alone. `.editorconfig`, `.gitleaksignore` and ignore comments in the code are not settings files in this sense: the change's own version applies. The `shellcheck` check fails when an `.editorconfig` in the folder of a checked script, or in a folder above it up to the first one with `root = true`, has a `shellcheck.*` key, overlong UTF-8 bytes (ShellCheck reads them as plain letters, so they can hide such a key) or, above its first section, a `root` value other than `true` or `false`: with any of these, ShellCheck may not use the rules of `.shellcheckrc` alone.

The static-analysis tools treat their configuration in one of two ways:

- `ast-grep`, `hadolint` and `yamllint` read their rules only from `melodic-software/standards`. A configuration in the checked repository has no effect.
- `ruff`, `biome`, `ty`, `tombi`, `osv-scanner` and `knip` read the repository's own configuration. When a change edits, adds or removes it, the tool runs with the version of the change and again with the version, exclusions and limits of the base branch, and a finding in either run blocks. The second run does not count findings that the unchanged base branch already has, so an edit that only loosens a rule can merge alone, such as an `osv-scanner.toml` entry for an advisory without a fix. For `ruff` and `ty` it uses the higher Python version of the two sides. An exclusion can therefore move between that configuration and `automation.json` in one change. When the tool also fails on the unchanged base branch, only the version of the change applies, with a warning, so a broken configuration can be repaired. For `knip`, an entry that names a file without wildcards or ranges applies at once, and an edited `knip.ts` or `knip.js` fails: move its settings to `knip.json`. `knip` runs once for each `package.json` that no package above it lists as a workspace. A nested `package.json` that sets only the module type or descriptive fields such as `name` counts as part of the package around it. A nested package without its own `knip` configuration uses the nearest one above it, with the path patterns read relative to that package. `.knip-suppressions.json` is ignored.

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

### What the central merge job may merge

`pr-automerge-dependabot-fleet.yml` handles open pull requests in a list of repositories. It only reports unless the caller sets `dry-run: false`, and it handles Dependabot alone unless the caller sets `session-pull-requests: true`. That adds the other authors on the trusted-actors list, except for sync, release and version-bump pull requests.

- **Proof:** a session pull request, and a Dependabot update that needs a review, must have a run of the shared review workflow on `main` for its exact commit and the default branch. The job reads the run's own review file. Both reviews must be `pass`, from a reviewer of that run; the one exception is a security review skipped as docs-only. A pass that the run reused from an earlier one is no proof. A review of a later push does count, although its code review is told to check only the earlier findings and the new hunks. It may do so only when the code review before it passed for every part of the change; the same rule held for that one, so the chain starts with a code review of the whole change. The commit of that earlier review must also have had the review workflow file of the base branch, because an edited one can write any review file. After a code review that was skipped, for example by a rate limit or a switch, the next one covers the whole change again. The same happens when the deltas of a follow-up would not show everything since the earlier review: a changed path is in no part of the review (a file taken out of the pull request, the old name of a rename, a lock file or an image), a part lists a file that no earlier part listed and that is unchanged or was already in the pull request (one that was binary until now), git cannot read a version, or a delta is larger than one part of a full review (150 KB). A review file from before this rule (`schema_version` 1) is no proof and is not built on. A review started by hand covers the whole change: it uses no earlier verdict, finding or delta, and no later review builds on it. The run that started last decides, also when a person started it or ran an older one again: while it runs, or when it did not pass, the pull request stays open. A run that ended without a review file and without a verdict job, for example a cancelled one, does not count, so an older pass of the same commit still does. Comments, labels and check names are no proof. For a session pull request, the review file must also say that all changed content was shown to a reviewer in full: a binary, media, generated, vendored or lock file, a submodule, a cut line, or a part that the diff leaves out keeps it open for a merge by hand, but a pure rename or an identical copy does not. A file that `stages.diff-partitioning.skipPaths` leaves out on purpose does not either. A file in a `vendor` folder counts as vendored only when `.gitattributes` on the base branch marks it `linguist-vendored` or `linguist-generated`. In a repository that this job does not merge, the mark holds nothing. Reviewers still read a marked file whose path matches `TIER_A_PATTERNS` in `packages/automation-core/src/capabilities/diff-partitioning/diff-classify.ts`, such as `SKILL.md` or a path with `auth` in it, so the mark does not hold a merge for that file. A review does not build on an earlier one that lacks this list, or that was not shown all of a file that is shown now. When GitHub refuses to give the review file, the job leaves the pull request open and warns.
- **Hand-started review in `CI Status`:** it counts only when neither review was left out. The run's review file must say `pass` for both, or name a skip that `CI Status` also accepts for a pushed commit: a rate limit, a switch, or a docs-only change for the security review. Without a review file, the verdict comment must say so. A run of one stage, such as `security-review`, turns nothing green.
- **Dependabot updates that need a review:** a review that Dependabot's own push started on the default branch counts like the others, and the newest run still decides. Both reviews must pass without a finding. A docs-only skip and a pass by Codex, whose number of findings can be unknown, do not count. A verdict comment that is not clean stops the merge; no comment releases one.
- **This repository:** a review of a pull request event is proof here too, because the caller uses the shared workflow on `main`. A review started by hand is no proof here: the caller runs `verify-trigger.yml` with `$/`, and GitHub then records it with a commit and not with `@main`.
- **Holds:** a draft, a merge hold label, a changed base branch, another pull request from the same branch with another base, or two failed merge queue runs of the same commit. For a Dependabot update, two removals from the queue for any reason are enough. An owner decision label holds for good, even after it is removed.
- **Listed paths:** `.github/actions/automerge-dependabot/merge-paths.json` names the paths that a session that did not write the change merges by hand, among them every file with review rules or code owners, and the few that the owner merges because they decide who gets access. `everyRepository` holds in each repository, so no other list repeats it. A session also merges a change of `automation.json` by hand when it touches a review, a merge rule, or the switch or mode of a secret, vulnerability or workflow scan. This file is public, so a repository that is not public keeps its further paths in `.github/merge-paths.json` on its default branch: `{ "owner": [], "session": [] }`. Without that file the job merges nothing there. In every repository, a session also merges a workflow file by hand when it uses an `environment:`, before or after the change. A pull request that changes a listed path gets one comment that names it. One with 300 or more changed files stays open, because the job cannot list them all.
- **Dependabot files:** an update may change only the dependency files of its ecosystem (`.github/actions/automerge-dependabot/changed-files.cjs`), and may not add, delete or rename a file.
- **Auto-merge:** the job never turns it on, because it stays on for commits that are pushed later. It turns it off for a Dependabot update that fails its gate, has a hold label, or changes a listed path or another file than those, also while the update waits for something else. Auto-merge that a person turned on stays on.
- **Switching it off:** the caller, `pr-automerge-dependabot-fleet.yml` in `melodic-software/standards`, decides. A repository that is not in its `MERGE_REPOSITORIES` list is only reported. Session pull requests stay out while the caller does not set `session-pull-requests`. To stop every merge at once, [disable that workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows). The merge switches in a repository's `automation.json` (`pull-request-merging`, `merge`, `merge-pull-request`) belong to the agent lanes; this job does not read them.
- **Tokens:** the job decides with tokens that can only read. It makes a token that can write only for what it decided, and checks the proof, the paths and every hold again just before each merge.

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
- **Packages for agents**: The agent's sandbox reaches no package registry. Before the agent of `implement-work-item`, `unblock-pull-request`, `simplify-code` or `tidy-code` starts, the `install-agent-packages` action installs what the repository's lock files name. No setting is needed. When a package manager's step fails, the lane stops before it uses the model. `unblock-pull-request` goes on without those packages, because the lock file may be why the pull request is blocked. A package's code runs in the agent's shell when the agent builds or runs the tests, and it can change the patch.
  - **npm**: A `package-lock.json` at the repository root is installed from the public npm registry, without install scripts. Every package in the lock file needs an address there and a sha512 hash. A bundled one, which has neither, must be listed in `bundleDependencies` of a package around it that has both, or lie inside such a bundled package. Also, the repository's `.npmrc` is not read. The step fails when the lock file breaks these rules or does not match `package.json`, git does not ignore `node_modules`, the repository tracks a link in such a folder, or a workspace's `bin` file is not committed as executable with LF line ends. The reasons are in [ADR 0006](adr/0006-install-locked-packages-before-an-agent-starts.md).
  - **.NET**: A `global.json` at the repository root decides the SDK. Without that file, no SDK and no NuGet packages are installed. The file must set `sdk.version`, because otherwise the newest LTS SDK is installed, and the agent's build may pick another one. The SDK is installed also when the repository tracks no `packages.lock.json`, so a failed SDK setup stops the lane there too. The packages of every tracked `packages.lock.json` come from nuget.org and must match their hash there. The repository's `nuget.config` is not read, so a package from a private feed fails the step. When only the packages fail, the agent of `unblock-pull-request` still has the `dotnet` command. The agent's `dotnet` builds offline and one project at a time. The sandbox blocks Unix sockets, so `dotnet test` with Microsoft.Testing.Platform and `dotnet format` with a project stop with a message that names the command to use instead. The reasons are in [ADR 0007](adr/0007-fetch-nuget-packages-without-evaluating-the-repository.md).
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
