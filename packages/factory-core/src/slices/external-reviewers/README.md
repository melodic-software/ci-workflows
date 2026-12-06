# External Reviewers Slice

Pure policy pass for external automated review-thread triage (`bugbot-triage`). Zero Node builtins, zero I/O.

- `bugbot-triage.ts`: 3-way rubric (`auto-resolve`, `fix-required`, `escalate-human`) with a hard soundness invariant protecting `security`, `privacy`, `auth`, `migration`, and `concurrency` threads from ever being auto-dismissed.
