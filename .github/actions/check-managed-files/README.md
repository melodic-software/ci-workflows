# check-managed-files

Fails a pull request that hand-edits a file managed by
`melodic-software/standards`' sync-manifest. A standards-sync pull request is
verified instead of exempted:

- the PR is opened by `melodic-standards-sync[bot]` from `chore/standards-sync`
  in the same repository;
- every PR commit is authored by the sync App (login and noreply email) and
  committed by `web-flow` with a valid GitHub signature;
- every changed path is an added or modified managed destination, or a
  deleted path `sync-manifest.sh retired-paths` lists for the target, and
  `sync-manifest.sh apply` from standards `main` onto the PR head leaves no
  byte, mode, untracked or ignored-file difference.

The content check is the gate; the commit identity check is a second layer.

## Dependabot pull requests

A pull request opened by `dependabot[bot]` (account id `49699333`) skips the
guard only when every commit on it has author id `49699333`, committer
`web-flow` (id `19864447`) and a signature verified with reason `valid`, and
the last listed commit is the checked head. This is the identity rule
`pr-automerge-dependabot` uses. A commit anyone else pushed to the
`dependabot/*` branch, an unreadable commit list, or a moved head drops the
pull request to the hand-edit check, which fails on any managed-file edit.

## Merge groups

A `merge_group` payload names no pull request, so the guard maps the group to
the pull requests it holds and checks each one's own diff:

- It reads the queued pull request's number from the group's head ref,
  `gh-readonly-queue/<base>/pr-<N>-<sha>`, and reads it with `pulls.get`. A
  stack lands as one group, so while a pull request targets another pull
  request's branch rather than the queue's base branch, the guard reads that
  one too, down to the base branch.
- Each pull request gets the mode the rules above select. A hand-edit pull
  request fails on any managed path in its own file list from
  `pulls.listFiles`. A Dependabot pull request is skipped only when its commits
  pass the Dependabot check. A sync pull request must be queued alone: its
  commit identity is checked again, and the group's commits are verified
  against standards `main` as resolved when the group runs, so a sync that
  `main` has moved past fails in the queue.
- The run fails when the head ref names no pull request, a pull request or its
  file list cannot be read, the walk does not reach the base branch, or a path
  that `merge_group.base_sha...head_sha` changes belongs to none of the group's
  pull requests.

The head ref names only the group's last pull request, so the merge queue must
use `grouping_strategy: ALLGREEN`, as for
[check-contract](../pr-require-checks/check-contract/README.md). Under
`HEADGREEN`, a pull request that failed its own group can still merge inside a
later group, whose diff starts after it.

## Transient read errors and rate limits

Every GitHub read the guard makes, in pull request and merge-group runs alike,
is retried on transient server errors (HTTP 500, 502, 503 or 504, or a network
failure) and on GitHub API rate limits. A server error is retried after a short
backoff, or after the response's `Retry-After` when it is short; a primary rate
limit waits until `x-ratelimit-reset` and retries once; a secondary rate limit
backs off exponentially per GitHub's guidance. Any other 4xx (a 403 permission
failure, 404 or 422) fails at once. Each wait logs a warning naming the read,
the answer and the wait, and every final failure names the attempts made. All
waits in one run share a 420 s job wait budget, which leaves margin inside a
10-minute job timeout. [`retry.cjs`](retry.cjs) holds the attempt counts and
waits, and `retry.test.cjs` pins them.

## Why standards `main`, not a SHA the PR names

Sync mode checks out standards at `main` when the check runs and verifies
against that commit. A SHA taken from the PR could name any older standards
commit and roll managed files back to stale content. If `main` moves while a
sync is in flight, the check fails closed: the sync workflow runs on every
standards `main` push, updates the PR, and CI re-runs.

## Caller requirements

The action is a trust boundary only when the PR cannot change it:

- Reference it at a full commit SHA, which the org Actions policy requires of
  every action
  (`uses: melodic-software/ci-workflows/.github/actions/check-managed-files@<sha>`),
  from a workflow file that CODEOWNERS protects. With `uses: ./...`, as in
  ci-workflows' own dogfood job, the PR edits the code that grades it.
- Grant the job `pull-requests: read` (sync and Dependabot modes list the PR's
  commits; a hand-edit check lists the PR's files; a merge group reads each
  queued pull request and its files) and
  `contents: read`.
- To guard a merge queue, run the job on `merge_group` as well as
  `pull_request`.
- No checkout step is needed. In a `pull_request` run that keeps the default
  `repository`, `base-ref` and `head-ref`, the hand-edit check reads the pull
  request's changed files from `pulls.listFiles` (one call per 100 files) and
  clones nothing, so a pull request that touches no managed file costs a
  standards checkout and the manifest lookup. Every other run, and a pull
  request whose list reaches the 3000-file API cap or cannot be read, checks
  out `repository` at `head-ref` with `fetch-depth: 0` and
  `persist-credentials: false`, so the base and head commits are both present
  (in a merge group, `merge_group.base_sha` and `head_sha`); the guard skips
  that checkout when it skips. A caller that still runs its own
  `actions/checkout` keeps working, at any fetch depth: the action fetches the
  full history into the same checkout and leaves untracked files in place. A
  caller that uses the action by local path (`uses: ./...`) needs its own
  checkout to load it.

```yaml
jobs:
  managed-files:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      pull-requests: read
    steps:
      - uses: melodic-software/ci-workflows/.github/actions/check-managed-files@<sha>
```
