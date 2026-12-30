# CI workflows glossary

Terms owned by `ci-workflows` and `@melodic-software/automation-core`. Organization-wide automation terms — [Capability](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#capability), [Checkpoint](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#checkpoint), [Effect](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#effect), [Harness](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#harness), [Lane](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#lane), [Leg](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#leg), [Provider](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#provider), and [Stage](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md#stage) — live in the [automation glossary](https://github.com/melodic-software/standards/blob/main/standards/process/automation-glossary.md). Autonomy tiers live in [autonomy boundaries](https://github.com/melodic-software/standards/blob/main/standards/process/autonomy-boundaries.md), runner roles live in [runner selection](https://github.com/melodic-software/standards/blob/main/standards/engineering/github-actions-workflows.md#runner-selection), and `automation.json` stage entries live in [`schemas/v1/automation.schema.json`](schemas/v1/automation.schema.json). `Avoid:` marks names we rejected.

## Model level

Automation asks for a level, never for a model version, so a new model release changes one file: [`levels.json`](.github/actions/run-automation-core/levels.json) maps each level to an unversioned Claude Code [model alias](https://code.claude.com/docs/en/model-config#model-aliases). A maintainer updates it when the leading model for `frontier` changes. Avoid: `CapabilityTier`.

A level is a trade of speed, cost and intelligence. Ask for the lowest level that does the work well.

| Level | What it trades | What it is for |
| - | - | - |
| `fast` | The least intelligence, for the shortest wait and the lowest price | Simple work in large numbers, where a check catches a wrong answer |
| `balanced` | Some intelligence, for less time and money than `strong` | Well-scoped work: the goal is clear, no design decision is open, and a check decides whether the result is right |
| `strong` | Time and money, for the judgment that complex work needs | Work with many steps or open decisions, and the work of leading other agents. Start here when unsure |
| `frontier` | Whatever time and money the leading model costs, for the most intelligence | Work where a mistake costs the most, such as security |

The order never changes, but two neighboring levels can stand for the same model. Name the level that the work needs, not the model that you expect.

The first three rows follow the speed and cost order of Anthropic's [model selection matrix](https://platform.claude.com/docs/en/about-claude/models/choosing-a-model#model-selection-matrix). For `frontier`, we currently map to `best` rather than `fable`: `fable` [costs more](https://platform.claude.com/docs/en/about-claude/pricing), and [independent scores](https://artificialanalysis.ai/leaderboards/models) (reviewed 2026-12-23) put Opus first even though Anthropic's selection matrix and [task table](https://claude.dev/blog/which-claude-model-should-you-build-with#pick-a-model-by-task) name Fable for the highest capability, deep research, and leading many subagents. The rest is our judgment.

## Partition

One bounded slice of a pull request diff or mutant set evaluated independently by a review or mutation-testing stage and reduced into a single stage verdict. Distinct from a leg.

## Tool permission

Canonical abstract action that an agent's tools may perform inside its sandbox, translated to harness-specific tool names and checked against read-only effects.
