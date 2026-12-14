# Automation Capability Map

| Capability | Stage | Effects | Max Bytes | Evidence | Prompt | Output Schema |
| --- | --- | --- | --- | --- | --- | --- |
| `architecture-scanning` | `architecture-scanning` | read-only | 2560 | standard | `packages/automation-core/src/capabilities/architecture-scanning/architecture-scan.md` | `packages/automation-core/src/capabilities/architecture-scanning/architecture-scan.schema.json` |
| `code-simplification` | `code-simplification` | read-only, branch-push, pull-request-write | 2560 | run-proven | `packages/automation-core/src/capabilities/code-simplification/simplify.md` | `packages/automation-core/src/capabilities/code-simplification/simplify.schema.json` |
| `code-tidying` | `code-tidying` | read-only, branch-push, pull-request-write | 2560 | run-proven | `packages/automation-core/src/capabilities/code-tidying/tidy.md` | `packages/automation-core/src/capabilities/code-tidying/tidy.schema.json` |
| `exploration` | `exploration` | read-only | 2560 | standard | `packages/automation-core/src/capabilities/exploration/explore.md` | `packages/automation-core/src/capabilities/exploration/explore.schema.json` |
| `mutation-testing` | `mutation-testing` | read-only | 2560 | standard | `packages/automation-core/src/capabilities/mutation-testing/mutation-test.md` | `packages/automation-core/src/capabilities/mutation-testing/mutation-test.schema.json` |
| `pull-request-review` | `code-review` | read-only | 2560 | standard | `packages/automation-core/src/capabilities/pull-request-review/code-review.md` | `packages/automation-core/src/capabilities/pull-request-review/code-review.schema.json` |
| `pull-request-review` | `security-review` | read-only | 2816 | standard | `packages/automation-core/src/capabilities/pull-request-review/security-review.md` | `packages/automation-core/src/capabilities/pull-request-review/security-review.schema.json` |
| `pull-request-review` | `spec-verify` | read-only | 2560 | run-proven | `packages/automation-core/src/capabilities/pull-request-review/spec-verify.md` | `packages/automation-core/src/capabilities/pull-request-review/spec-verify.schema.json` |
| `pull-request-unblocking` | `pull-request-unblocking` | read-only, branch-push, pull-request-write | 2560 | run-proven | `packages/automation-core/src/capabilities/pull-request-unblocking/unblock-fix.md` | `packages/automation-core/src/capabilities/pull-request-unblocking/unblock-fix.schema.json` |
| `research` | `research` | read-only | 2560 | standard | `packages/automation-core/src/capabilities/research/research.md` | `packages/automation-core/src/capabilities/research/research.schema.json` |
| `work-implementation` | `work-implementation` | read-only, branch-push, pull-request-write | 2880 | run-proven | `packages/automation-core/src/capabilities/work-implementation/implement.md` | `packages/automation-core/src/capabilities/work-implementation/implement.schema.json` |
| `work-triage` | `work-triage` | read-only, comment, label, issue-write | 2816 | standard | `packages/automation-core/src/capabilities/work-triage/work-triage.md` | `packages/automation-core/src/capabilities/work-triage/work-triage.schema.json` |
