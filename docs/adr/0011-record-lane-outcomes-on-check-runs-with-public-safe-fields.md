# Record lane outcomes on check runs with public-safe fields

A Claude lane writes one `lane-outcome` JSON record per leg in a check-run annotation message. [`schemas/lane-outcome.v1.schema.json`](../../schemas/lane-outcome.v1.schema.json) is its public contract. Because the repositories running these lanes are public, every record, annotation, step summary, artifact, and comment carrying one is public.

- Emitters write only closed enum values, schema-checked fixed patterns, or counts.
- `credential.secret` and `credential.role` hold secret names only (`<ROLE>_CLAUDE_API_KEY` or `[<ROLE>_]CLAUDE_CODE_OAUTH_TOKEN`), never secret values, prefixes (`sk-ant-`), or credential-shaped strings.
- Email addresses, hostnames, machine paths, runner names, and user names must not appear in any field.
- Free text, model output, and raw error text never fill an enum field; unmapped values become `other` or are omitted. Absent or out-of-shape sources are omitted, never guessed. Readers may treat any violating record as unreadable.
- Records are capped at 1,024 characters (dropping `models`, `usage`, `windows`, then `githubCalls` in order) because `actions/runner` truncates workflow-command annotations at 4,096 characters.

## Considered options

- **Send records to Application Insights.** Bills by volume, and daily caps or sampling drop records.
- **Write records to a private telemetry repository.** Requires a new write permission on the lanes App to store data that is already safe to publish.

## Consequences

- Records stay on check runs, where agents and external merge gates already read them without extra credentials or storage costs.
- Within `v: 1`, fields and `class` values are additive only; readers ignore unknown fields and classes and reject unknown `v`. Taking `traceId` from `parent-traceparent` is the one meaning change kept in `v: 1`, because readers join records to run attempts by `runId` and `runAttempt` rather than `traceId`.
- Legacy `key=value` tokens in the human sentence are retired; `failure-class` remains an action output while annotation readers use `class`.
