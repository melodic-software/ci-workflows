# Judge pull request checks against the base branch settings

A pull request must not weaken the checks that judge it. On `pull_request` and `merge_group`, shared checks therefore also read the base branch's settings and enforce the stricter side:

- **`check-policy-ratchets`** blocks on findings under either base or head `checks.ratchets` and mode.
- **`resolve-run-checks-options`** merges `automation.json` of both sides: a check runs if either side enables it, the stricter mode applies, exclusions count only when both sides allow them, comment-lint ceilings only fall, and removing `tsconfig.json`, `pyrightconfig.json`, or `global.json` fails while matching code remains. `options-json` overrides both sides. Ceilings in `.github/static-analysis-ratchets.json` also take the stricter side.
- **Linter settings files** (`.shellcheckrc`, `.github/actionlint.yaml`, gitleaks, editorconfig-checker, psscriptanalyzer) and **repository-configured static analysis tools** (`ruff`, `biome`, `ty`, `tombi`, `gdscript`, `sqruff`, `osv-scanner`, `knip`) run twice when a change edits, adds, or removes their config, with base and with head settings, and both runs must pass; the tools ignore findings that the base already has. `shellcheck` also refuses `.editorconfig` files with `shellcheck.*` keys, overlong UTF-8, or invalid `root` values. `ast-grep`, `hadolint`, and `yamllint` read rules from `melodic-software/standards` only.

Without a base config file, shipped defaults apply, plus the change's own whole-file tool exclusions. When base settings are invalid or already fail on the base branch, shipped defaults or head settings apply with a warning, so a repair can merge. A base that cannot be read fails the check.

## Considered options

- **Judge a pull request by its own head settings.** It could disable a check, add an exclusion, or raise a limit beside violating code.
- **Fail closed on invalid base settings.** A broken base config would block its own repair.

## Consequences

- A relaxed setting merges alone first, judged by the old settings.
- This guarantee holds only where edits to `.github/workflows` are gated: on `pull_request`, a change can edit the calling workflow, including `options-json`, `config-path`, and `base-ref`.
- Callers must re-run checks when a pull request's base changes (`pull_request` `edited` with `changes.base`) or require a merge queue, since a check passed against a looser base stays green after retargeting.
