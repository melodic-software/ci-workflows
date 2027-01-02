# Record lane outcomes on check runs with public-safe fields

Each Claude lane writes one `lane-outcome` JSON record per leg in a check-run annotation conforming to [`schemas/lane-outcome.v1.schema.json`](../../schemas/lane-outcome.v1.schema.json). Because repositories are public, records hold only closed enums, schema-checked patterns, secret names (never values or prefixes), and counts—never PII, hostnames, paths, raw errors, or model text (unmapped values become `other` or are omitted). Records cap at 1,024 characters (shedding `models`, `usage`, `windows`, `githubCalls` in order) because `actions/runner` truncates annotations at 4,096 characters.

## Considered options

- **Send records to Application Insights.** Bills by volume, and daily caps or sampling drop records.
- **Write records to a private telemetry repository.** Requires a new write permission on the lanes App to store data already safe to publish.

## Consequences

- Records live on check runs, readable by agents and external merge gates with no extra credentials or storage cost; readers may reject violating records.
- Within `v: 1`, fields and `class` values are additive only; readers ignore unknown fields/classes and reject unknown `v`. Sourcing `traceId` from `parent-traceparent` is the one semantic change kept in `v: 1`, as joins use `runId` and `runAttempt`.
- `failure-class` stays an action output while annotation readers use `class`.

## Confirmation

- [`schemas/lane-outcome.v1.schema.json`](../../schemas/lane-outcome.v1.schema.json)
- [`outcome-step-record.test.cjs`](../../.github/actions/report-lane-outcome/outcome-step-record.test.cjs)
- [`lane-outcome-emitters.test.cjs`](../../.github/scripts/lane-outcome-emitters.test.cjs)
