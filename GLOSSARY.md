# CI workflows glossary

Terms owned by `ci-workflows` and `@melodic-software/automation-core`. Organization-wide automation terms — [Capability](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#capability), [Checkpoint](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#checkpoint), [Effect](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#effect), [Harness](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#harness), [Lane](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#lane), [Leg](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#leg), [Model level](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#model-level), [Provider](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#provider), and [Stage](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#stage) — live in the [automation glossary](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md). Autonomy tiers live in [autonomy boundaries](https://github.com/melodic-software/standards/blob/main/standards/process/autonomy-boundaries.md), runner roles live in [runner selection](https://github.com/melodic-software/standards/blob/main/standards/engineering/github-actions-workflows.md#runner-selection), and `automation.json` stage entries live in [`schemas/v1/automation.schema.json`](schemas/v1/automation.schema.json). `Avoid:` marks names we rejected.

## Model level

The section covers only how this repository uses the shared term. [`levels.json`](.github/actions/run-automation-core/levels.json) maps each level to an unversioned Claude Code [model alias](https://code.claude.com/docs/en/model-config#model-aliases). A maintainer updates it when the leading model for `frontier` changes.

Ask for the lowest level that does the work well:

| Level | What it trades | What it is for |
| - | - | - |
| `fast` | The least intelligence, for the shortest wait and the lowest price | Simple work in large numbers, where a check catches a wrong answer |
| `balanced` | Some intelligence, for less time and money than `strong` | Well-scoped work: the goal is clear, no design decision is open, and a check decides whether the result is right |
| `strong` | Time and money, for the judgment that complex work needs | Work with many steps or open decisions, and the work of leading other agents. Start here when unsure |
| `frontier` | Whatever time and money the leading model costs, for the most intelligence | Work where a mistake costs the most, such as security |

The order never changes, but two neighboring levels can stand for the same model. Name the level that the work needs, not the model that you expect.

## Partition

One bounded slice of a pull request diff or mutant set evaluated independently by a review or mutation-testing stage and reduced into a single stage verdict. Distinct from a leg.

## Tool permission

Canonical abstract action that an agent's tools may perform inside its sandbox, translated to harness-specific tool names and checked against read-only effects.
