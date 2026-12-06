# Claude Lane and Runtime Helper Actions

Composite actions powering isolated Claude lanes, credential selection, budget reporting, pinned Node setup, and transcript uploads. Back to [ci-workflows README](../../README.md#actions). Each input's meaning and default is documented inline in the action's `inputs:` block.

## Actions

### `run-claude-cli`

runs one prompt with headless `claude -p` for
an agent-mode lane on a Linux runner, installing the Claude Code CLI
version `cli-version` names (`latest` by default, or an exact version).
With `require-slash-command` and `fallback-prompt-file` set, a leg whose
init message does not list that command in `slash_commands` is stopped at
that message and run again on the fallback prompt; the `slash-command`
output says `listed` or `missing`.
Each invocation runs one leg on one
credential: pass exactly one of `api-key`, `subscription-token` and
`fallback-token`, or the action fails closed. A key leg hands off to the subscription, output
`handoff` set to `true`, when it ends in a credit stop (report-lane-outcome's
opt-in `credit-stop` class: the role's credits are used up) or with its key
refused by the API with numeric status 401 (disabled or deleted) or 402
(billing), class `auth`; an error-type string with no numeric status
hands off nothing. A 403 (`permission_error`, class `auth`) hands off
nothing either and stops the run. A Console key is bound to one
workspace, or acts across several, and carries its identity's workspace
role ([authentication](https://platform.claude.com/docs/en/manage-claude/authentication));
the Console has no per-model or per-endpoint restriction on it
([model configuration](https://code.claude.com/docs/en/model-config)).
So a 403, which the [API errors page](https://platform.claude.com/docs/en/api/errors)
defines as the key lacking permission for the resource, is a key or
workspace setting the owner fixes, and a handoff would hide it. The
step's error line, the job summary's Error cell, the log record and
report-lane-outcome's record name the API status, error type,
`error_code` and `request_id` whenever the CLI's own error text carries
them. `lane-class` keeps `credit-stop` or `auth`, so the job summary and
the log name the reason and a dead key stays visible.
Any other failure hands off nothing. Rotating a
key stays the owner's manual step. With `fallback-ready: true`, a
subscription leg hands off too, to the fallback leg on the central
fallback subscription's org secret `FALLBACK_CLAUDE_CODE_OAUTH_TOKEN`
(`fallback-token`, recorded under that name for every role), when it ends
in a limit stop (a `rejected` `rate_limit_event` with its reset), a credit
stop, or a 401 or 402; a 403, a throttle with no rejected event, or any
other stop hands off nothing, and the fallback leg never hands off. The
`handoff-reason` output names the stop: `credit-stop` or `auth` from a key
leg, `limit-stop`, `credit-stop` or `auth` from a subscription leg. A
subscription leg's `auth` handoff adds a warning annotation naming the
refused secret, so the owner replaces it even when the fallback job
succeeds, and the job summary's Stop note for any handoff to the fallback
job says the fallback job runs instead. A caller whose subscription leg is
the last, with no fallback job, but that still ends green on a capacity
stop passes `fallback-ready: handoff-only`: the leg hands off on the same
stops with the same outputs, and its warning and Stop note say no further
leg runs. A
subscription leg's credit stop keeps its class. A caller that falls back to
the subscription does so in a second job (the two-job pattern below);
a caller that does not reports `credit-stop` as `rate-limit`. The leg's CLI
environment has every credential and workflow file-command variable
removed and its one credential set. The step's `GITHUB_ENV`,
`GITHUB_PATH`, `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY` and `GITHUB_STATE`
files are bound read-only for the leg and anything it leaves running, and
restored to their exact content after it ends, before the action writes
its own outputs (`lane-class` included); the installed CLI tree and
`_work/_actions` have their write bits removed while it runs. Code the leg
runs still runs as the runner
user, so a lane that gives the model unrestricted Bash, or any
code-running tool beyond fixed
read-only command rules, runs the action in a job that holds no other
secret or write token and does its reporting and uploads in a downstream
job that validates its inputs; a lane whose Bash is limited to fixed
read-only rules may stay in one job. The CLI runs with
`--restricted`, so Bash and the other code-running tools are available
only when `tools` names them, and the CLI "loads only managed settings
and `--settings`" ([CLI reference](https://code.claude.com/docs/en/cli-reference)).
Callers run `apply-claude-managed-settings`
while sudo still works, then runner isolation (sudo and docker removed,
bubblewrap and socat installed, and on Ubuntu 24.04
`kernel.apparmor_restrict_unprivileged_userns=0`), then the head checkout,
and run no head code before the action. It fails closed when the settings
are missing or unpinned, sudo works, the docker socket is writable,
`bwrap --unshare-pid` fails, socat does not run while `sandbox` is on, or
the step environment sets `NODE_OPTIONS`,
`LD_PRELOAD`, `LD_LIBRARY_PATH`, `BASH_ENV`, `NODE_EXTRA_CA_CERTS`,
`NODE_TLS_REJECT_UNAUTHORIZED` or a `*_PROXY` variable other than
`NO_PROXY`. The CLI installs from the public npm registry, outside any
checkout's `.npmrc`. Its outputs match report-check-run's `lane-*` inputs, plus
`credential` (a secret name), `execution-file`, a JSONL `log-file`, and,
on a successful leg with `json-schema-file`, a `structured-output-file`
holding the result's `structured_output`; the action writes each of the
last two only after a credential scan, and a hit on the structured output
fails the step, with `lane-class` `credential-stop` when the leg otherwise
ended clean. Read the structured output from that file, never from
`execution-file`. The action scans `execution-file` the same way but keeps
it, since callers parse it, and reports the scan as
`execution-file-clean`: `true` only when the file read and held no
credential, `false` on a hit or a missing or unreadable file. Gate any
upload of it on `execution-file-clean == 'true'`, so an empty value from a
step that failed early stays closed. The CLI receives a `TRACEPARENT` under
the run attempt's lane-outcome trace id; telemetry stays off unless
`otel-receiver` is `true` (below). Every log line records the `lane` and
the funding `role` whose secrets the caller passed. The secret names are
always the role's, `<ROLE>_CLAUDE_API_KEY` and
`<ROLE>_CLAUDE_CODE_OAUTH_TOKEN` with the role upper-snake, or the fixed
`FALLBACK_CLAUDE_CODE_OAUTH_TOKEN`. The job summary
shows only closed tokens; the CLI's own error line stays in the log. Each
leg stops after `leg-timeout-minutes`, 30 by default, and at once when the
CLI starts waiting out a `rejected` `rate_limit_event` whose reset is more
than `watchdog-max-wait-ms` away (a 429 retry follows it with no model
output between), which ends as the limit stop above. `tools`,
`allowed-tools`, `disallowed-tools` and `json-schema-file` pass through to
the CLI flags of the same names. `disallow-mcp` (`true` by default) appends
`mcp__*` to `--disallowedTools` (deduplicated when `disallowed-tools`
already lists it), so MCP tools stay blocked alongside `--strict-mcp-config`
unless a lane explicitly sets `disallow-mcp: false`. `plugin-dirs` passes each directory to
`--plugin-dir` and `--add-dir`, so a plugin's skills can read their own
files under `--restricted`; `add-dirs` passes more `--add-dir` directories.
Each entry must resolve, with no `..` part, to an existing directory inside
`GITHUB_WORKSPACE`. Uploading the log is the caller's.

**Sandbox.** `sandbox` (`true` by default) passes the CLI
`--settings '{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"failIfUnavailable":true,"network":{"allowedDomains":["github.com","api.github.com"]}}}'`:
Bash runs under bubblewrap, a command that fails there is not retried
unsandboxed, a sandbox that cannot start fails the leg at startup, and its
network reaches only GitHub through the sandbox's
proxy, which uses socat
([sandboxing](https://code.claude.com/docs/en/sandboxing)). A caller
whose Bash needs other hosts, such as a nested `claude` or `npm ci`, sets
`sandbox: false`, which passes no settings and skips the socat check, so
that Bash runs unsandboxed as the runner user.

**Outside reads.** `block-outside-reads` (`false` by default) adds
`"permissions":{"blockReadsOutsideWorkingDirectories":true}` to those
settings (or passes only that block when `sandbox` is `false`), so Claude
Code refuses Read, Grep, Glob and LSP calls on paths outside the leg's
working directories in every permission mode, and, with the sandbox on,
denies sandboxed commands the home directory and the user-file roots
(`/home`, `/root`, `/mnt` and the like) apart from the working
directories; Bash can still read other paths such as `/etc` and `/tmp`
([settings reference](https://code.claude.com/docs/en/settings-reference)).
It needs Claude Code 2.1.257 or later, so with an older `cli-version` it
fails the step. With `permission-mode: dontAsk`, `--restricted` and
`dontAsk` refuse these file-tool reads already; the block keeps them
refused in any mode.

**Live view.** `live-log` (`true` by default) prints the agent's text and
each tool call to the step log as the CLI emits them, inside the step's
`::stop-commands::` block, so no printed line runs as a workflow command.
Each line starts with `[turn <n>]`; a tool call prints as
`tool <name> <arg>=<value>`, each value cut to 200 characters with
newlines collapsed. Tool results, thinking, system and user messages, the
final result text and an assistant message the CLI wrote as an error never
print, and a line holding the leg's credential or an Anthropic key shape
prints as `[line withheld: it matched the credential check]`. A lane whose
agent reads private content sets `live-log: false`.

**Telemetry receiver.** `otel-receiver` (`false` by default) keeps the leg's
OpenTelemetry traces and logs. Left off, the action starts nothing and the
leg's environment is unchanged. Set to `true`, the step runs an
[OTLP/HTTP](https://opentelemetry.io/docs/specs/otlp/#otlphttp) receiver in
its own process, bound to `127.0.0.1` on a free port, and points the CLI at
it with `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_TRACES_EXPORTER=otlp`
and `OTEL_LOGS_EXPORTER=otlp`, with metrics off
([Claude Code monitoring](https://code.claude.com/docs/en/monitoring-usage)).
Inherited `OTEL_*` settings are removed, so prompt and tool content stay
redacted; OTLP settings in the managed settings still win. The CLI's span
ids are kept as sent. The `otel-file` output is JSONL with one export request
per line, written only after a scan finds no credential in it, and is never
printed. Pass it to `upload-lane-transcript`'s `otel-file`, the only way to
upload it, which scans and seals it. The receiver stops when the leg ends,
however it ends, and a receiver failure adds a warning without changing the
leg's outcome. A leg's tool processes share the runner's loopback, so they
can send the receiver data too; the receiver keeps at most 60 MiB.

**Loopback key proxy.** By default the managed settings must pin
`env.ANTHROPIC_BASE_URL` to `https://api.anthropic.com`. A caller that
routes the leg through a key proxy on the runner's loopback, so the leg
holds a dummy key and the proxy holds the real one, sets
`loopback-base-url` on both this action and
`apply-claude-managed-settings` to exactly `http://127.0.0.1:<port>` or
`http://[::1]:<port>` (no path, query, fragment or userinfo; a zero or
default port is refused), and passes `settings` that pin that value. Claude
Code documents `ANTHROPIC_BASE_URL` as the way to "route requests through
a proxy or gateway" ([environment
variables](https://code.claude.com/docs/en/env-vars)). The opt-in is
allowed only on an `api-key` leg: with `subscription-token` or
`fallback-token` the step fails before the leg runs, because developers
"may not collect, store, or intermediate Claude.ai credentials or session
tokens" ([legal and
compliance](https://code.claude.com/docs/en/legal-and-compliance)). The
action cannot see what the proxy injects upstream: the proxy itself must
hold only a Console key. Both actions check the settings with the same
module, `run-claude-cli/managed-settings.cjs`.

The leg's tool processes share the runner's loopback, so any of them can
reach the proxy. The proxy must forward only requests that carry the
dummy key, a random value made fresh per run and passed as `api-key` (the
leg's subprocess scrub keeps it from tool processes); forward only the API
paths and models the lane needs; and run as another user, started before
runner isolation, until the leg ends.

**Two-job pattern for the subscription fallback.** Two legs in one job
would share the runner user, the filesystem and the environment, so the
fallback runs on a new VM. Job A runs the key leg with `api-key` only
(`continue-on-error: true` on the step) and exposes `handoff` and
`lane-class` as job outputs. Job B runs the subscription leg with
`subscription-token` only. Only job B references the OAuth secret, and it:

- declares `needs: A` and
  `if: needs.A.outputs.handoff == 'true'`, an exact compare,
  and never writes job A's outputs into a `run:` script;
- runs on a fixed GitHub-hosted label (`runs-on: ubuntu-24.04`), never a
  caller-supplied runner;
- repeats job A's hardening from the start: a fresh checkout,
  `apply-claude-managed-settings`, runner isolation, then the action;
- reads only trusted inputs: no artifact download from job A and no
  cache restore.

Job A's outcome step also runs on a handoff and passes `handoff` from
the action's own output, so its record carries `handoff: true`: a
handoff run writes two lane records, one per credential attempt. Job B
passes report-lane-outcome's `fallback-reason`, `credit-stop`, `auth` or
`no-key` from job A's `lane-class` and key presence, so its record says
why it ran, a dead key included. A status job that needs both reads job
B's outcome when it ran, else job A's, and writes no lane record. A lane
that writes does it in a separate job with no model that needs both and
reads job B's outputs when it ran, else job A's, so the write happens
once.

A third job C, the fallback leg, follows the same rules after job B: job
B's credential step outputs `fallback-ready` from
`secrets.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN != ''` (never the value) and
passes it to the action; job C declares `needs` on job B,
`if: needs.B.outputs.handoff == 'true'`, runs with `fallback-token` only,
and passes `fallback-reason` from job B's `handoff-reason` through fixed
compares. The status and write jobs read job C's outputs when it ran,
else job B's, else job A's. With the fallback secret empty, job B never
hands off and job C never runs.

### `apply-claude-managed-settings`

writes the root-owned
`/etc/claude-code/managed-settings.json` that pins `apiKeyHelper` and
`env.ANTHROPIC_BASE_URL`, disables bypassPermissions mode and sets
`allowManagedHooksOnly` (or the caller's `disableAllHooks`), so head code
cannot repoint the lane's credential or add a hook. Needs sudo, so it runs
before runner isolation; run-claude-cli refuses to run without the file.
`loopback-base-url` lets the settings pin a loopback key proxy instead of
the public API (see run-claude-cli's loopback key proxy above).
`drop-in-file` and `drop-in-name` instead write one root-owned
`/etc/claude-code/managed-settings.d/<drop-in-name>.json` and leave
`managed-settings.json` alone. The file may set only `pluginConfigs`, so a
drop-in never overrides a key the lane pin owns; a job that runs no Claude
CLI can hand a script its plugin options this way, from a default-branch
checkout.

### `install-subprocess-isolation`

every Claude lane's
bubblewrap and socat install: from the image's package lists first, the
lists refreshed only when that fails, within one apt budget, failing closed
without either tool. `remove-sudo: "true"` then removes sudo and docker
access in the same step. Uses no Actions cache, since the cache unpacks
while sudo still works (its `action.yml` says why).

### `report-api-budget`

a lane job's last step: the `api-calls` notice (`github-token=N not-modified=M graphql=K`),
the `api-routes` notice (`github-token <route>=<count> ... rest=<count>`)
and the `api-budget` notice (`token=github-token ... cost=N`) the hub
collector reads, built from the `x-ratelimit-*` headers and URLs of the
job's own requests, so it spends none (its `action.yml` describes what it
does).

### `resolve-branch-tip`

a branch's tip SHA from one
`git ls-remote` authenticated with the job token (`contents: read`), for a
later `actions/checkout` that takes a full SHA and so skips checkout's
hash-algorithm REST call. GitHub rate-limits unauthenticated git reads from
shared runner addresses
([changelog](https://github.blog/changelog/2025-05-08-updated-rate-limits-for-unauthenticated-requests/)),
so a 401 or 403 fails at once and only a timeout or a 5xx is retried, at
most 3 tries. `unambiguous-sha` is the same SHA only while no tag shares
the branch's name (its `action.yml` describes what it does).

### `setup-pinned-node`

the exact Node a version file pins,
from the tool cache or a signature-checked nodejs.org download, with no
GitHub API call; `markdownlint` and `check-managed-files` run its script
in place of `actions/setup-node` (its `README.md` says why).

### `check-key-credit`

skips the key job while the key's credit stop in any job of the repository on
the same key is inside `key-credit-window-hours` (default 1), reading one
artifact name, `key-credit-stop-<SECRET_NAME>`, with the job token (one call),
and runs the key on any failure. Past the window, while that marker is still
kept, a second call reads the probing marker `key-credit-probing-<SECRET_NAME>`:
the first gate to pass the key uploads it (kept 7 days), and later gates skip
while it is newer than the action's `probe-minutes` input (default 15). A gate
that reads before the probe is listed still passes the key. The window backs off
from those same reads: each consecutive credit stop doubles it, capped at 24
hours, and `key-credit-reset-at` (the rotation tool's `vars.KEY_CREDIT_RESET_AT`)
starts it over. A key whose credit returns on its monthly cycle, or one set
by hand with `gh secret set`, writes no reset, so it waits out the current
step, at most 24 hours; the action's `action.yml` gives the one-line manual
reset. An empty `window-hours` or `probe-minutes` is the default, so callers
pass an unset `vars.KEY_CREDIT_WINDOW_HOURS` as it is. Lanes call it through
`select-model-credential` (below), not directly.

### `select-model-credential`

the one place a legacy Claude
model lane picks its credential: the role's API key, then its subscription
token, then the central fallback token, each leg its own job. A `start`
call reads the key's credit history (`check-key-credit`, its calls only)
and names the first leg; a call first in each leg job decides whether that
leg's model runs from whether its secret is set (passed as
`secrets.X != ''`, never a value); a call last in each leg job names the
next job's leg from the launcher's handoff. Each job's `if:` compares that
`next-leg` output to its own leg. `key-off` holds the key off by hand,
which the credit history cannot; every key leg passes the org variable
`CLAUDE_API_KEYS_DISABLED` (`true` in any letter case sends every keyed
lane to the subscription; unset or `false` keeps the key) (its `action.yml`
describes the inputs; `select.cjs` the rules).

### `upload-lane-transcript`

scans a leg's execution file,
seals it to the caller's `lane-transcript-public-key` input and uploads only
the sealed file for 7 days, for claude-code-plugins' transcript puller. An
empty key skips with a notice (its `action.yml` describes the record and
artifact name). An optional `otel-file` adds the leg's telemetry to the same
artifact as a second sealed file; telemetry that cannot be kept is left out
and never costs the transcript. Its `gate-path` and `hide-trace-ids` inputs
pass through to `scan-upload`.
