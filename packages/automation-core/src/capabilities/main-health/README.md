# Main health

Use [the public API](index.ts) to answer two questions about one SHA. `classifyMainLanding` describes queue coverage at landing. `classifyMainHealth` adds checks that ran on the default branch and the expected schedule. Keep both results when projecting history.

## Evidence contract

Supply the [normalized input](classify.ts) for one repository and gate. The collector verifies workflow identity, repository, target branch, required scope and terminal run metadata before supplying evidence. Use full lowercase commit SHAs, UTC ISO timestamps and positive run IDs and attempts. A candidate has `landed: false`. Supply `tipSha` to detect superseded landings and `bypassed` for an owner bypass. A bypass needs independent main evidence.

Only a successful group at the exact landed SHA provides queue coverage. A failed candidate cannot demote main. The latest matching push or scheduled completion takes precedence, ordered by completion time, run ID and attempt. A verified rerun can clear an earlier failure. Conflicting copies of an attempt provide no proof.

## Freshness and replay

Pass the last due cron time (including any delivery grace) and the last observed cron time. Omit `cron` for repositories without a schedule. A missed cron takes precedence over positive coverage and leaves a known failure visible. The classifier reads no clock and performs no recovery actions.

Replay [the shared vectors](fixtures/main-health-vectors.json) from any consumer. Each row contains `input`, expected `landing` and expected `health`. The [tests](main-health.test.ts) replay reversed and duplicate deliveries.
