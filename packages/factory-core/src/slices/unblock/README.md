# Unblock Slice

Pure bounded event-driven PR unblock eligibility evaluation, round-marker parsing, `<3 KB` remediation prompt generation, bot-thread auto-resolution validation, and co-located `unblock-fix` lane prompt/schema for `factory-pr-pipeline-unblock.yml`. Zero Node builtins, zero I/O.

- `unblock.ts` & `unblock-markers.ts`: Evaluates bounded unblock eligibility (`evaluateUnblockEligibility`), parses/formats trusted automation round markers (`<!-- factory-unblock-round: N head=<sha> -->`), and renders `<3 KB` fix prompts (`buildUnblockPrompt`).
- `unblock-helpers.ts`: CI log/annotation excerpt extraction, token redaction, and bot-only allowlisted thread resolution validation (`evaluateAutoResolvableThreads`, `validateResolvedThreads`).
- Co-located `unblock-fix.md`, `unblock-fix.manifest.json`, and `unblock-fix.schema.json`.
