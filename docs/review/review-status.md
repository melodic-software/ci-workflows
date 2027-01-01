# The result of a review

The commit status `Pull Request Review` on the head commit of a pull request holds the result of its AI review. GitHub keeps commit statuses, so a refused review is still found after the files of its run have expired.

Programs in this repository read it with [`review-result.mjs`](../../.github/actions/_review-verdict/review-result.mjs). The texts stand only in [`review-status.ts`](../../packages/automation-core/src/shared/code-hosting/review-status.ts).

## How to read it

1. List all pages of `GET /repos/{owner}/{repo}/commits/{sha}/statuses`. GitHub returns the newest status first. In a private repository, the token needs `statuses: read`.
2. Keep the statuses with the context `Pull Request Review` and the creator `melodic-automation-lanes[bot]`.
3. Skip every status whose description is not in the table. It records a label, a pause, an exemption or the answer of a person, and not the result of a review.
4. The first status that is left is the newest result.

In GraphQL, `commit.status.context(name:)` returns only the newest status, which can be one to skip. Use the REST list to find a refused review.

| Description | Result |
| --- | --- |
| `Review outcome: pass (code and security reviewed)` | Passed. AI reviewed code and security and reported no error. |
| `Review outcome: pass` | Passed. A part was not reviewed, or the status does not say so. |
| `Review outcome: pass (without an AI review)` | Passed by fixed rules only. |
| `Review outcome: fail` | Failed. |
| `Waits for a person: see the review` | On hold. |
| `Waits for a person: see the review, then remove needs-human to release it` | On hold, release offered. |
| `Waits for approval` | On hold, release offered through the approval of the deployment. |
| Contains `AI review is down`, or starts with `Waits for quota` | Refused: no AI reviewed the commit. |

The other values:

- **Commit:** the one that has the status.
- **Time of the next start:** the ISO time after `until` in the description of a refused review. Without it, the time is unknown.
- **Run:** the number after `/actions/runs/` in `target_url`.
- **Time of the result:** `created_at`.

## Readers outside this repository

They still read the hidden line `automation-review-pull-request:v1` of the review comment and have to move before the comment goes away:

| Repository | Program | What it needs |
| --- | --- | --- |
| `standards` | `.github/capabilities/refused-reviews/rerun-reviews.ts` | Refused or not, and the time of the next start |
| `standards` | `distribution/report-waiting-dependabot.sh` | The newest result |
| `automation-console` | `pr-hold-reason.ts` | The newest result, and whether a release is offered |

In private repositories, `standards` must first grant `statuses: read` to the jobs that call `review-pull-request.yml`, `unblock-pull-request.yml` and `pr-review-resolve-trigger.yml`. Only then may these workflows request it, because GitHub does not start a called workflow that requests more than its caller grants.

## Pull requests that were open before

They need no change, because their commits already have this status. Descriptions of that time do not say whether a release was offered or what a pass covers. So removing `needs-human` there starts a new review, and a version bump with such a pass waits for a person or a new review.
