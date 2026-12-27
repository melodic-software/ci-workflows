# CI workflows glossary

Terms owned by `ci-workflows` and `@melodic-software/automation-core`. Organization-wide automation terms — [Capability](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#capability), [Checkpoint](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#checkpoint), [Effect](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#effect), [Harness](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#harness), [Lane](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#lane), [Leg](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#leg), [Provider](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#provider), and [Stage](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#stage) — are defined in the [automation glossary](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md) and are not redefined here. `Avoid:` marks names we rejected.

## AutonomyTier

Level (`1`, `2`, or `3`) declaring how much human oversight a capability requires: autonomous-safe (`1`), agent-reviewed (`2`), or human-intent mandatory (`3`).

## CapabilityTier

Abstract model quality class (`frontier`, `strong`, `balanced`, or `fast`) selected by routing policy and resolved to a concrete model for a harness and provider; configured stages default to `balanced` or higher, never `fast`.

## Partition

One bounded slice of a pull request diff or mutant set evaluated independently by a review or mutation-testing stage and reduced into a single stage verdict. Distinct from a leg, which is a credential attempt inside a lane run.

## RunnerRole

Logical compute slot (`agentRunner`, `controlRunner`, or `tokenBrokerRunner`) that a workflow job targets so jobs never bind directly to a specific host or machine label.

## StagePolicyEntry

Per-stage policy block under `stages.<stage>` in `automation.json` governing enablement, stage mode (defined by the `mode` enum in [`schemas/v1/automation.schema.json`](schemas/v1/automation.schema.json)), escalation triggers, and skip rules.

## ToolPermission

Canonical abstract action (`read`, `search`, `edit`, `write`, `shell`, or `web`) that an agent's tools may perform inside its sandbox, translated to harness-specific tool names and checked against read-only effects.

Avoid: CanonicalCapability

## WorkflowActionOption

Structured non-secret key passed through a composite action's `options-json` or `payload-file` overlay and merged with explicit legacy inputs by `merge-action-options`, keeping action signatures compact while excluding secrets.
