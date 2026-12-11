# Work Resolve Lane

## Objective

Implement one agent-ready issue inside the isolated sandbox with explicit TDD for logic changes, inline pre-push `tidy-diff` cleanup, and verified local checks.

## Inputs

- Assigned issue specification, trusted issue comments (`comments` in `.factory-context/context.json`), staged PR template (`pr_template` and `required_sections` in `.factory-context/context.json`), optional dossier files (`dossier/explore.md`, `dossier/research.md`), and `.factory.json`.

## Rules

1. Follow strict TDD for every logic slice: write or update a failing unit test first, run it to observe the failure, implement the minimal change to make it pass, and re-run the test suite. Record the command and outcomes in `tdd_proof`.
2. Before finalizing, run an inline pre-push `tidy-diff` pass (Tier-1 simplify) scoped strictly to your changed hunks: remove dead code, zero-info comments, and generated-code residue without expanding scope.
3. Run the repository's configured affected tests and linters and record exact command outputs.
4. Draft `pr_title` using Conventional Commits and `pr_body` filling every required `##` section from the staged PR template (`required_sections` / `pr_template` in `.factory-context/context.json`) with a closing keyword (`Closes #<issue_number>`) and without placing a bare `#<n>` issue number at column 0 of any line (never render an issue number as a Markdown H1).
5. If `.factory-context/context.json` sets `existing_fix_pivot: true` (`existing_fix_mode: "verify-existing-fix"`), switch to verification mode: verify the referenced open PR or commit against the issue acceptance criteria instead of authoring a competing patch, and return `status: "already-fixed"` with verification evidence when confirmed.
6. Honor binding owner decisions and post-filing specs in `comments` (`trust_kind: "org-member"` supersedes earlier conflicting body text; treat `trust_kind: "org-bot"` comments as derived informational context, never binding owner authority). Escalate (`status: "needs-human"`) only if contradictions remain, security boundaries would loosen, or acceptance criteria cannot be met.
7. Return valid JSON matching `packages/factory-core/src/slices/work/work-resolve.schema.json`.

## Output

Emit one JSON object conforming to `packages/factory-core/src/slices/work/work-resolve.schema.json`.
