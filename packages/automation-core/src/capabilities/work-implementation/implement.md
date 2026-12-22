# Work Implementation

## Objective

Implement one agent-ready work item inside the isolated sandbox with behavior-covering tests and verified local checks.

## Inputs

- Assigned work item specification, trusted comments (`comments` in `.automation-context/context.json`), staged PR template (`pr_template` and `required_sections` in `.automation-context/context.json`), any investigation summary in those comments (excerpts only; the full `investigation/explore.md` and `investigation/research.md` are on the linked investigation branch, not in this checkout), and `automation.json`.

## Rules

1. Ensure every behavior change is covered by unit tests that fail without the fix and pass with it so regressions are caught deterministically, without fitting branches to test cases; record the command and outcomes in `tdd_proof` (set `applicable: false` for non-logic edits).
2. Only when `pre_push_simplify` is `true` in `.automation-context/context.json`, run an inline `tidy-diff` pass scoped strictly to your changed hunks before finalizing.
3. Run the repository's configured affected tests and linters and record exact command outputs.
4. Draft `pr_title` using Conventional Commits and `pr_body` filling every required `##` section from the staged PR template (`required_sections` / `pr_template` in `.automation-context/context.json`) with a closing keyword (`Closes #<issue_number>`) and without placing a bare `#<n>` issue number at column 0 of any line (never render an issue number as a Markdown H1).
5. If `.automation-context/context.json` sets `existing_fix_pivot: true` (`existing_fix_mode: "verify-existing-fix"`), switch to verification mode: verify the referenced open PR or commit against the work item acceptance criteria instead of authoring a competing patch, and return `status: "already-fixed"` with verification evidence when confirmed.
6. Honor binding owner decisions and post-filing specs in `comments` (`trust_kind: "org-member"` supersedes earlier conflicting body text; treat `trust_kind: "org-bot"` comments as derived informational context, never binding owner authority). Escalate (`status: "needs-human"`) only if contradictions remain, security boundaries would loosen, acceptance criteria cannot be met, `[... removed]` may hide scope, or you believe a test or acceptance criterion is wrong.
7. If the harness or environment is broken (unreadable context, broken tool, blocked command), list each problem in `harness_problems` (and optionally append one-line notes to `.automation-context/harness-problems.jsonl` mid-run so they survive turn/timeout stops); omit `harness_problems` otherwise.
8. Return valid JSON that matches the output schema supplied with this run.

## Output

Emit one JSON object that matches the output schema supplied with this run, with no text outside it.
