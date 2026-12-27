# CI workflows glossary

Terms owned by `ci-workflows` and `@melodic-software/automation-core`. Organization-wide automation terms — [Capability](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#capability), [Checkpoint](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#checkpoint), [Effect](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#effect), [Harness](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#harness), [Lane](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#lane), [Leg](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#leg), [Provider](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#provider), and [Stage](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#stage) — live in the [automation glossary](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md). Autonomy tiers live in [autonomy boundaries](https://github.com/melodic-software/standards/blob/main/standards/process/autonomy-boundaries.md), model levels (`frontier`, `strong`, `balanced`, `fast`; avoid `CapabilityTier`) live in [model levels](https://github.com/melodic-software/standards/blob/main/components/model-routing/README.md), runner roles live in [runner selection](https://github.com/melodic-software/standards/blob/main/standards/engineering/github-actions-workflows.md#runner-selection), and `automation.json` stage entries live in [`schemas/v1/automation.schema.json`](schemas/v1/automation.schema.json). `Avoid:` marks names we rejected.

## Partition

One bounded slice of a pull request diff or mutant set evaluated independently by a review or mutation-testing stage and reduced into a single stage verdict. Distinct from a leg.

## Tool permission

Canonical abstract action (`read`, `search`, `edit`, `write`, `shell`, or `web`) that an agent's tools may perform inside its sandbox, translated to harness-specific tool names and checked against read-only effects.

Avoid: CanonicalCapability
