## Parameters

- `SCOPE`: `entire-repository` (`entire-repository` | `branch-diff` | `recent:<window>` | `<path>` — default sweeps every non-excluded code file across the repository; narrow with one or more paths, a branch diff against the default branch, or a recent time window such as `recent:48h`)
- `INCLUDE_DOCS`: `false` (`false` | `true` — when `true`, include non-historical documentation files for factual staleness and dead-reference checks only, never prose rewrites or append-only records)
- `VERIFY_LEVEL`: `standard` (`standard` | `strict` | `light` — `standard` runs one independent fresh-context refutation check over the final combined diff on whole-repo sweeps plus final cross-ecosystem verification; `strict` also checks every changed group, in every scope; `light` runs canonical cross-ecosystem verification only)
- `DELIVERY_MODE`: `ask-before-merge` (`ask-before-merge` | `end-to-end` | `ask-before-commit` | `read-only`)
- `HARNESS_OVERLAY`: `auto` (`auto` | `none` | explicit overlay path or URL — if this prompt was loaded from a local checkout or remote starter alongside `harnesses/<slug>.md`, apply the matching runtime overlay; on raw copy-paste into an unrelated repository, do not search the target repository for `harnesses/` and instead use your runtime's native simplification, batching, isolation, and verification capabilities directly)

## Prompt

Run a structured, behavior-preserving simplification sweep over `SCOPE` in dependency-ordered, ecosystem-grouped waves, applying a four-lens cleanup review per group, resolving cross-group improvements in-run, and verifying all affected ecosystems before delivery. Focus on code quality and structural cleanliness only—do not mix correctness bug-hunting into this pass (if you spot a suspected correctness defect, note it separately without changing intended behavior).

1. **Discover the target universe and check preconditions:**
   - For `entire-repository`, enumerate all tracked and untracked non-ignored files from the repository root (narrowed by any trailing path if provided). Before mutating, verify that no file in the swept universe has uncommitted tracked edits; if any do, stop and name them rather than mixing in-flight work into a simplification commit.
   - For `branch-diff`, union files changed since the merge base with the default branch plus uncommitted working-tree edits. For `recent:<window>`, union files committed within the window plus uncommitted working-tree edits.

2. **Filter and protect exclusions:**
   - Keep source code, build/project configuration, and lint/format configuration.
   - Exclude lockfiles, data fixtures, vendored/generated/externally synced directories (record externally synced paths as read-only deferrals rather than editing them), and agent/enforcement configuration unless explicitly authorized.
   - Protect append-only and historical records unconditionally (changelogs, release histories, accepted decision records, or any file declaring itself append-only or immutable)—even when `INCLUDE_DOCS` is `true`.

3. **Group by ecosystem in dependency order:**
   - Partition remaining files into focused groups by ecosystem and directory, splitting large groups (>25 files) along subdirectory boundaries so each pass stays focused.
   - Identify canonical source-versus-generated clusters; remove generated copies from edit groups, simplify only the canonical source, and run the repository's own regeneration step. When canonical ownership is ambiguous, defer the cluster instead of guessing.
   - Order waves strictly by dependency: root configuration → shared libraries and tooling → core/application modules → cross-cutting tests.
   - For `entire-repository` sweeps, confirm the group inventory before mutating when operating interactively (skip mutation altogether under `read-only`).

4. **Run four-lens review and single-pass cleanup per group:**
   - For each group, evaluate all **four cleanup lenses** in a single focused pass by default (avoiding redundant file re-reads across four separate subagents on small or medium groups), reserving parallel read-only lens fan-out for genuinely large groups where context limits justify duplicate reads (disclosing single-pass vs. fan-out mode in the final summary):
     - **Reuse:** Flag code that re-implements something the codebase already provides; search shared/utility modules and adjacent files, and name the existing helper to call instead.
     - **Simplification:** Flag unnecessary complexity—redundant or derivable state, copy-paste with slight variation, deep nesting, and dead code left behind; name the simpler form that does the same job.
     - **Efficiency:** Flag wasted work—redundant computation or repeated I/O, independent operations run sequentially, blocking work on startup or hot paths, and long-lived objects built from closures or captured environments that retain an oversized enclosing scope instead of explicit minimal fields; name the cheaper alternative.
     - **Altitude:** Flag symptom-patching bandaids and special cases layered onto shared infrastructure instead of fixing the underlying mechanism at the right depth; name the simpler, more general change.
   - Each lens reports findings with `file:line`, a one-line `summary`, and the concrete cost (what is duplicated, wasted, or harder to maintain).
   - Under `read-only`, deduplicate findings across lenses and report them without modifying files.
   - Otherwise, run **one** mutating cleanup pass per group (never run two overlapping mutating passes on the same file). Deduplicate findings targeting the same line or mechanism across lenses and apply each remaining fix directly, preserving every observable contract (public APIs, CLI flags, exit codes, schemas, wire/output formats). Skip findings that would alter intended behavior or are false positives (noting each skip concisely without arguing). Parallelize disjoint independent groups within safe concurrency limits; serialize groups with cross-group dependencies or single-session native simplification tools.
   - Enforce a **fix-first deferral contract**: apply every safe, verifiable simplification now. Defer only when an explicit ground applies (`HUMAN-DECISION`, `TOO-LARGE`, `CROSS-GROUP`, or `PROTECTED`), recording `- <path>:<line> — <description>. Ground: <ground>. Reason: <why>.`

5. **Resolve cross-group deferrals in-run:**
   - Deduplicate collected deferrals across groups and run one follow-up resolution wave for fixable items (especially `CROSS-GROUP` refactors), giving each pass the complete spanned file set so wave boundaries no longer block the fix.
   - Do not file backlog issues by default; retain only surviving `HUMAN-DECISION`, `TOO-LARGE`, `PROTECTED`, or unresolved items for the final report.

6. **Verify and deliver:**
   - At `VERIFY_LEVEL: standard` (for `entire-repository`), run one independent fresh-context refutation check over the final combined diff to verify behavioral equivalence and catch regressions that tests miss; at `VERIFY_LEVEL: strict`, in every scope, also run one on each changed group. When only one group changed, that single check covers both.
   - Run the repository's canonical build, lint, type, and test commands across every affected ecosystem; report files with no mapped test suite honestly as unmapped rather than passing.
   - Deliver strictly per `DELIVERY_MODE`: `read-only` reports only; `ask-before-commit` leaves verified edits local/staged; `ask-before-merge` commits on an isolated branch/worktree, pushes, and opens a green pull request without merging; `end-to-end` merges low-risk PRs once checks and reviews are green and holds high-blast-radius PRs (architecture, schema/public contract, security/trust boundary, permission/cost control, or irreversible data/infrastructure; hold when uncertain) for explicit pre-approval.

7. **Closeout summary:** Report scope, files scanned, execution mode (single-agent four-lens default vs. parallel lens fan-out), per-group results table (`Group | Files | Changes | Skipped | Deferred | Verification`), resolved-in-run items, any surviving deferrals or suspected correctness bugs noted separately with `path:line` and grounds, cross-ecosystem verification results, and any task or environment problems hit during the run.
