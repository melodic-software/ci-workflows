# Run shared automation from this repository, one workflow per capability

Shared automation moved out of the now-retired `claude-code-plugins` marketplace into this repository: each capability is one reusable workflow backed by `packages/automation-core`, and repositories add thin callers plus `automation.json`.

## Considered options

- **Keep workflows and grants in `claude-code-plugins`.** Coupled every caller to a plugin marketplace's `main` branch.
- **One workflow per small activity with separate model and report jobs.** Earlier shape; unblocking alone took eleven workflows.

## Consequences

- Callers depend on workflow paths and inputs here, so renames or removals require coordinated caller updates.
- Because logs here are public, caller checks never read private repositories: [`check-workflow-call-surface.cjs`](../../.github/scripts/check-workflow-call-surface.cjs) checks public callers and validates private contracts against `approvedReusableWorkflowContracts` / `approvedActionContracts` in `melodic-software/standards` (`components/workflow-contracts/policy.json`); [`check-caller-settings.ts`](../../.github/scripts/check-caller-settings.ts) reads public settings only.
- Uncovered gaps: private settings, `options-json` keys, behavior changes, and private-only breaks (optional input made required, removed output, or caller merged past a failed check).

## Confirmation

- [`check-workflow-call-surface.cjs`](../../.github/scripts/check-workflow-call-surface.cjs)
- [`check-workflow-call-surface.test.cjs`](../../.github/scripts/check-workflow-call-surface.test.cjs)
- [`check-caller-settings.ts`](../../.github/scripts/check-caller-settings.ts)
- [`check-caller-settings.test.ts`](../../.github/scripts/check-caller-settings.test.ts)
