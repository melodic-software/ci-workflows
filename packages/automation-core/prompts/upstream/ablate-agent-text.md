## Parameters

- `SCOPE`: `current-repository` (or explicit repository/path list)
- `TASK_COUNT`: `1-2` (representative real tasks from the target repository)
- `REPLICATES`: `3` (fresh isolated runs per condition)
- `PRUNE_RULE`: `drop the larger text set unless its median beats the smaller set by at least 2 points with no probe regressions`
- `CONDITIONS`: `A: full current instructions/skills | B: domain-only instructions | C: minimal root instructions only (0 skills/extra docs)`
- `OUTPUT_MODE`: `read-only` (`read-only` | `apply`)
- `HARNESS_OVERLAY`: `auto` (`auto` | `none` | explicit overlay path or URL — if this prompt was loaded from a local checkout or remote starter alongside `harnesses/<slug>.md`, apply the matching runtime overlay; on raw copy-paste into an unrelated repository, do not search the target repository for `harnesses/` and instead use your runtime's native isolated workspace, transcript-inspection, and independent judging capabilities directly)

## Prompt

Audit all unstructured agent-facing text within `SCOPE` (root instruction files, scoped rules, skills, and architecture/spec markdown docs) and replace as much of it as possible with executable code, types, lints, and tests. Then prove empirically what text actually earns its context window.

1. **Inventory and classify:** List every unstructured agent-facing file in `SCOPE` with its byte size, recording total bytes before and after edits. Classify each individual claim — not just whole files — into:
   - **Restates code or types** (delete — including package scripts or rules an existing linter or compiler check already enforces)
   - **Mechanically enforceable** (convert into architecture, types, a typed API, a lint whose error message names the replacement, or a test; verify each new check fails on a real violation, then delete the replaced prose completely)
   - **Irreducible judgment call** (candidate to keep, only if concise and placed in the lowest-frequency tier)

2. **Prune and enforce first:**
   - Under `read-only`, report the proposed executable checks, dead-prose deletions, and minimal root instructions without modifying tracked files; under `apply`, move enforceable rules into architecture, CI, lints, and tests first, prove each new check fails on a real violation, and delete the replaced prose completely (never leave duplicate prose beside an enforcing check).
   - Never delete an operational, runtime, or security rule based on a speculative sketch for code you did not inspect or edit; retain operational, risk, and policy guardrails until real enforcing code exists and passes verification.
   - Shrink always-loaded root instructions to concise survivors that automated checks cannot catch; keep task-specific judgment calls in on-demand skills or path-scoped rules instead of moving them into always-loaded root files.
   - **Proportional early exit:** If zero prose survives Step 2, or if the only survivors after Step 2 are concise unencodable operational, security, or policy guardrails in a single short file, stop here and report concisely without running an ablation or byte-count ceremony.

3. **Run a blinded ablation eval on surviving prose:**
   - Pick `TASK_COUNT` representative real tasks from this repository, each with deterministic stress/probe tests first and a compact 3–6 criterion objective rubric for subjective dimensions (add a negative-control task when instructions could over-trigger or bloat unrelated work). Hold tests and rubrics back from candidates.
   - Pre-register `PRUNE_RULE`, tasks, exclusion rules, and checks before running any arm. Pilot the baseline once to rule out ceiling or floor effects before scaling up.
   - **Observer-effect blinding:** Author candidate prompts as organic user requests and use sanitized project-shaped names for evaluator-introduced scaffolding (worktree directories, branch names, role names, and harness glue). Exclude meta words (`eval`, `test`, `judge`, `experiment`, `rubric`, `score`, `compare`, `benchmark`, `candidate`, `arena`) from evaluator-introduced names and prompt phrasing that would reveal the evaluation — leaving pre-existing repository paths and ordinary domain or engineering vocabulary untouched. Never tell candidates other arms exist, and omit chain-eliciting cues asking which rules or skills were used.
   - Run `REPLICATES` fresh isolated replicates per arm across `CONDITIONS` on clean commits that differ strictly in the text under test.
   - **Raw transcript leak and adherence audit:** Record each replicate's workspace path and session ID at launch, then audit every replicate's raw transcript strictly within this run's replicate workspaces (never scanning unrelated projects) to distinguish files actually opened from files passively present in the system prompt, and flag any cross-condition read of git history, sibling branches, or other runs. Grade instruction adherence from actual file opens and output shape, never self-report.
   - **Deterministic-first, order-balanced blinded grading:** Grade blinded diffs and built artifacts strictly (strip branch names, commit SHAs, worktree paths, and condition notes). Score deterministic probe tests first, skipping subjective judging when deterministic checks decide the outcome. When subjective scoring is needed, use a separate independent judge model (from another model family or vendor where available) launched from a neutral working directory; for pairwise comparisons, swap A/B order across two passes (counting order flips as ties) to cancel position bias, and check whether winners are merely longer (verbosity bias). Read candidate outputs end to end alongside the judge verdict before finalizing scores.

4. **Report, prune by the rule, and encode failures:**
   - Report the scorecard across `CONDITIONS` with medians, replicate spreads, probe pass rates, and total byte sizes before and after.
   - List every doc and skill that was never opened, every leak or blinding defect found in transcripts or artifacts, and every case where extra text helped or hurt.
   - List every task or environment problem (missing tool, failed credential, tests that could not run) with its exact symptom; report intention-to-treat totals over all assigned runs alongside clean-replicate medians, excluding failed environment replicates and replicates with a confirmed cross-condition leak from clean-replicate medians (or rerunning leaked replicates per the pre-registered exclusion rules) while keeping them counted in intention-to-treat totals.
   - Under `read-only`, list exact prune recommendations without modifying tracked files; under `apply`, delete every doc, rule, or skill that fails `PRUNE_RULE` (never rationalizing keeping unproven prose that missed the bar), except operational, runtime, security, and policy guardrails retained under Step 2 — report those as unproven rather than deleting them until real enforcing code exists and passes verification. Convert every recurring failure mode into an executable test, type, or lint rather than new prose.
