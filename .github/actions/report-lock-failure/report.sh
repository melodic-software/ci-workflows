#!/usr/bin/env bash
set -euo pipefail

: "${FAILURE_CLASSES?}"

lock_command='gh actions-lock --no-narrow --no-interactive'
where="in standards for a synced file; for any other in the target, together with the lock that ${lock_command} writes. Then run the sync again."
read -ra classes <<<"$FAILURE_CLASSES"
for class in "${classes[@]}"; do
  case "$class" in
    missing-ref) fix="A tag, branch, commit or repository that a workflow uses does not exist or cannot be read. Fix: point that uses: line at one that exists, ${where}" ;;
    invalid-workflow) fix="A workflow or action file cannot be locked: it does not parse, a \$/ path is wrong, or a ./ path leads to an action that uses other actions. Fix: correct that file (write \$/ instead of ./ and no @ref after it; replace an action of another repository that uses ./ itself), ${where}" ;;
    untrusted-tag) fix="An entry was held back: its tag was moved or deleted, no trusted release names its commit, or the new commit of an entry uses a tag that this sync may not add or move. Fix: a person compares the locked commit with the one that the tag names. If the new one is right, accept it in the target with ${lock_command} --relock, or with --accept-moved instead of --relock when the tag history was rewritten. Either can also move other entries, so check every changed commit in the actions.lock diff before you merge it. If it is not right, point the uses: line at a release that you trust. Then run the sync again. A release that is still in its cooldown clears on a later sync." ;;
    lock-mismatch) fix="The workflows and the lock of the target do not agree, or gh-actions-lock did not write that lock. Fix: in the target, restore the lock from an earlier commit if somebody edited it, run ${lock_command} (with --relock when it reports incomplete-lockfile, which can also move other entries), check every changed commit in the actions.lock diff, and merge the result. Then run the sync again." ;;
    api-error) fix='GitHub did not answer a read, or limited its rate. Fix: run the sync again once https://www.githubstatus.com reports no incident. If it repeats, look for a repository in the lock that was deleted or made private.' ;;
    *) class=tool-failure fix='The lock tool, its download, the publisher policy or the runner failed, or the step ran out of time. Fix: run the sync again. If it repeats, correct repin-actions-lock in ci-workflows.' ;;
  esac
  echo "::error::Lock not brought up to date (${class}): .github/workflows/actions.lock of this target. ${fix} Not a fix: editing actions.lock by hand, or merging the sync PR without the missing entries."
done
echo "The rest of the sync went on as usual. This log is public, so it names no entry. To see the entry, run ${lock_command} --verify in a clone of the target. If that reports nothing, copy the components into the clone and run repin-actions-lock/relock.sh there with RELOCK_SHOW_DETAILS=true, RELOCK_LOCK_BIN set to the gh-actions-lock binary, RELOCK_OFFICIAL_POLICY set to components/dependabot-policy/policy.json in standards, and RELOCK_MANAGED_WORKFLOWS set to the .github/workflows paths that distribution/sync-manifest.sh dest-paths in standards prints for the target, and RELOCK_RETIRED_WORKFLOWS to those that its retired-paths prints."
exit 1
