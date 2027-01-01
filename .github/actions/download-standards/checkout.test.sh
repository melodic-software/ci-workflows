#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

upstream="$temporary_directory/standards"
git -c init.defaultBranch=main init -q "$upstream"
git -C "$upstream" config uploadpack.allowAnySHA1InWant true
commit() {
  printf '%s\n' "$2" >"$upstream/$1"
  git -C "$upstream" add -- "$1"
  git -C "$upstream" -c user.name=t -c user.email=t@example.invalid commit -q -m "$1"
  git -C "$upstream" rev-parse HEAD
}
first="$(commit .gitleaks.toml first)"

export STANDARDS_URL="file://$upstream"
export GITHUB_STEP_SUMMARY="$temporary_directory/summary"
new_job() {
  export RUNNER_TEMP="$temporary_directory/job-$1"
  mkdir -p -- "$RUNNER_TEMP"
  : >"$GITHUB_STEP_SUMMARY"
}

run() {
  rc=0
  out="$(bash "$action_directory/$1" 2>"$temporary_directory/err")" || rc=$?
  err="$(<"$temporary_directory/err")"
}

new_job 1
STANDARDS_REF=main run resolve.sh
[[ $rc -eq 0 ]] || fail "resolve main: exit $rc ($err)"
[[ $out == "$first" ]] || fail "resolve main: got '$out', want $first"
grep -qF "\`$first\`" "$GITHUB_STEP_SUMMARY" || fail "resolve main: the summary does not record $first"

STANDARDS_REF=main run checkout.sh
[[ $rc -eq 0 ]] || fail "checkout main: exit $rc ($err)"
[[ $out == "$RUNNER_TEMP/ci-workflows-standards/$first" ]] || fail "checkout main: path '$out'"
[[ "$(git -C "$out" rev-parse HEAD)" == "$first" ]] || fail "checkout main: HEAD is not $first"
[[ -z "$(git -C "$out" remote)" ]] || fail "checkout main: a remote is configured"
[[ "$(<"$out/.gitleaks.toml")" == first ]] || fail "checkout main: wrong content"
[[ "$(grep -c . "$GITHUB_STEP_SUMMARY")" -eq 1 ]] || fail "checkout main: the commit was recorded twice"

second="$(commit .gitleaks.toml second)"
STANDARDS_REF=main run checkout.sh
[[ $out == "$RUNNER_TEMP/ci-workflows-standards/$first" ]] || fail "same job: main moved under the job ($out)"

new_job 2
STANDARDS_REF="$first" run checkout.sh
[[ $rc -eq 0 ]] || fail "passed SHA: exit $rc ($err)"
[[ "$(<"$out/.gitleaks.toml")" == first ]] || fail "passed SHA: did not read $first"
grep -qF "\`$first\`" "$GITHUB_STEP_SUMMARY" || fail "passed SHA: the summary does not record $first"

new_job 3
STANDARDS_REF=main run checkout.sh
[[ "$(git -C "$out" rev-parse HEAD)" == "$second" ]] || fail "new job: did not read the new tip"

STANDARDS_URL="file://$temporary_directory/absent" STANDARDS_REF="$second" run checkout.sh
[[ $rc -eq 0 ]] || fail "reuse: exit $rc ($err)"

for saved in '' "${second:0:20}"; do
  new_job "saved-${#saved}"
  mkdir -p "$RUNNER_TEMP/ci-workflows-standards"
  printf '%s' "$saved" >"$RUNNER_TEMP/ci-workflows-standards/ref-main"
  ln "$RUNNER_TEMP/ci-workflows-standards/ref-main" "$RUNNER_TEMP/open-copy"
  STANDARDS_REF=main run resolve.sh
  [[ $rc -eq 0 && $out == "$second" ]] || fail "saved commit '$saved' was used: got '$out' (exit $rc, $err)"
  [[ "$(<"$RUNNER_TEMP/ci-workflows-standards/ref-main")" == "$second" ]] || fail "saved commit '$saved' was not replaced"
  [[ "$(<"$RUNNER_TEMP/open-copy")" == "$saved" ]] || fail "saved commit '$saved' was written in place"
done

new_job 4
STANDARDS_REF='bad..ref' run resolve.sh
[[ $rc -ne 0 && $err == *"neither a full commit SHA nor a branch name"* ]] || fail "bad ref: exit $rc ($err)"
STANDARDS_REF=absent run resolve.sh
[[ $rc -ne 0 && $err == *"has no branch absent"* ]] || fail "missing branch: exit $rc ($err)"
STANDARDS_URL="file://$temporary_directory/absent" STANDARDS_REF="$second" run checkout.sh
[[ $rc -ne 0 && $err == *"failed after 3 tries"* ]] || fail "unreachable: exit $rc ($err)"

caller="$temporary_directory/caller"
mkdir -p -- "$caller/docs"
config() {
  rc=0
  out="$(cd "$caller" && bash -c 'source "$1/lib.sh"; standards_config "$2" "$3" "$4"' _ \
    "$action_directory" "$@" 2>"$temporary_directory/err")" || rc=$?
  err="$(<"$temporary_directory/err")"
}
new_job 5
export STANDARDS_REF="$first"

printf 'own\n' >"$caller/.gitleaks.toml"
config .gitleaks.toml .gitleaks.toml .gitleaks.toml
[[ $rc -eq 0 && $out == .gitleaks.toml ]] || fail "in-tree copy: got '$out' (exit $rc)"
[[ ! -d $RUNNER_TEMP/ci-workflows-standards/$first ]] || fail "in-tree copy: standards was fetched"

ln -s missing "$caller/link.toml"
config link.toml link.toml .gitleaks.toml
[[ $rc -eq 0 && $out == link.toml ]] || fail "in-tree symlink: got '$out' (exit $rc)"

rm -- "$caller/.gitleaks.toml"
config .gitleaks.toml .gitleaks.toml .gitleaks.toml
[[ $rc -eq 0 && $out == "$RUNNER_TEMP/ci-workflows-standards/$first/.gitleaks.toml" ]] ||
  fail "no in-tree copy: got '$out' (exit $rc, $err)"
[[ $err == *"using .gitleaks.toml from melodic-software/standards at $first"* ]] ||
  fail "no in-tree copy: the log does not name the standards commit"

config docs/.gitleaks.toml .gitleaks.toml .gitleaks.toml
[[ $rc -eq 2 && -z $out && $err == *"config file not found: docs/.gitleaks.toml. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. To use the shared file from melodic-software/standards, leave that input out."* ]] ||
  fail "missing non-default path: got '$out' (exit $rc, $err)"

config .gitleaks.toml .gitleaks.toml absent.toml
[[ $rc -eq 2 && $err == *"has no absent.toml. Fix: restore absent.toml in melodic-software/standards, or commit .gitleaks.toml in this repository if it needs its own rules."* ]] || fail "missing standards file: exit $rc ($err)"

new_job 6
STANDARDS_URL="file://$temporary_directory/absent" config .gitleaks.toml .gitleaks.toml .gitleaks.toml
[[ $rc -eq 2 && -z $out && $err == *"failed after 3 tries"* ]] || fail "unreachable standards: exit $rc ($err)"
rc=0
(cd "$caller" && STANDARDS_URL="file://$temporary_directory/absent" bash -euo pipefail -c \
  'source "$1/lib.sh"; POLICY="$(standards_config .gitleaks.toml .gitleaks.toml .gitleaks.toml)"; echo "$POLICY"' \
  _ "$action_directory" >/dev/null 2>&1) || rc=$?
[[ $rc -eq 2 ]] || fail "unreachable standards in a reader's step: exit $rc"

new_job 7
STANDARDS_REF="$second" bash "$action_directory/checkout.sh" >"$temporary_directory/par1" 2>"$temporary_directory/par1.err" &
pid1=$!
STANDARDS_REF="$second" bash "$action_directory/checkout.sh" >"$temporary_directory/par2" 2>"$temporary_directory/par2.err" &
pid2=$!
rc1=0
rc2=0
wait "$pid1" || rc1=$?
wait "$pid2" || rc2=$?
[[ $rc1 -eq 0 && $rc2 -eq 0 ]] || fail "concurrent checkout failed: rc1=$rc1 rc2=$rc2"
[[ "$(<"$temporary_directory/par1")" == "$RUNNER_TEMP/ci-workflows-standards/$second" && "$(<"$temporary_directory/par2")" == "$RUNNER_TEMP/ci-workflows-standards/$second" ]] ||
  fail "concurrent checkout returned mismatched paths"

new_job 8
leftover="$temporary_directory/leftover"
git init -q "$leftover"
git -C "$leftover" config "url.file://$temporary_directory/absent.insteadOf" "$STANDARDS_URL"
cd "$leftover"
STANDARDS_REF=main run checkout.sh
cd "$action_directory"
[[ $rc -eq 0 && $out == "$RUNNER_TEMP/ci-workflows-standards/$second" ]] ||
  fail "working folder's git configuration was used: got '$out' (exit $rc, $err)"

export RUNNER_TEMP="$leftover/temp"
STANDARDS_REF=main run checkout.sh
[[ $rc -eq 0 && $out == "$RUNNER_TEMP/ci-workflows-standards/$second" ]] ||
  fail "a parent folder's git configuration was used: got '$out' (exit $rc, $err)"

new_job login
login="login-of-the-job"
GH_TOKEN="$login" GITHUB_TOKEN="$login" GIT_CONFIG_COUNT=2 \
  GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $login" \
  GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1="store --file=$login" \
  STANDARDS_REF=main run checkout.sh
[[ $rc -eq 0 ]] || fail "checkout with a login in the job: exit $rc ($err)"
! grep -rqaF -- "$login" "$out" || fail "the checkout, which agents read, holds a login of the job"
! grep -qv '^core\.' <<<"$(git config --file "$out/.git/config" --name-only --list)" ||
  fail "the checkout, which agents read, has more than the core settings of Git"

new_job 9
gh_out="$temporary_directory/run-sh-true.out"
: >"$gh_out"
STANDARDS_REF=main CHECKOUT=true GITHUB_OUTPUT="$gh_out" run run.sh
[[ $rc -eq 0 ]] || fail "run.sh checkout=true: exit $rc ($err)"
grep -qxF "sha=$second" "$gh_out" || fail "run.sh checkout=true: missing sha"
grep -qxF "path=$RUNNER_TEMP/ci-workflows-standards/$second" "$gh_out" || fail "run.sh checkout=true: missing path"

: >"$gh_out"
STANDARDS_REF=main CHECKOUT=false GITHUB_OUTPUT="$gh_out" run run.sh
[[ $rc -eq 0 ]] || fail "run.sh checkout=false: exit $rc ($err)"
grep -qxF "sha=$second" "$gh_out" || fail "run.sh checkout=false: missing sha"
grep -qxF "path=" "$gh_out" || fail "run.sh checkout=false: expected empty path"

STANDARDS_REF=main CHECKOUT=maybe GITHUB_OUTPUT="$gh_out" run run.sh
[[ $rc -ne 0 && $out == *"checkout must be true or false"* ]] || fail "run.sh invalid checkout: exit $rc ($out)"

new_job 10
clone="$temporary_directory/clone"
linked="$temporary_directory/linked"
git clone -q "$upstream" "$clone"
git -C "$clone" worktree add -q --detach "$linked"
for tree in "$clone" "$linked"; do
  before="$(ls -A "$tree")"
  for script in resolve.sh checkout.sh; do
    STANDARDS_DIR="$tree" STANDARDS_REF=main run "$script"
    [[ $rc -ne 0 && -z $out && $err == *"STANDARDS_DIR=$tree is a Git working tree"* ]] ||
      fail "$script in ${tree##*/}: a working tree was accepted (exit $rc, $out $err)"
    [[ "$(ls -A "$tree")" == "$before" ]] || fail "$script in ${tree##*/}: wrote into the working tree"
  done
done
STANDARDS_DIR="$clone/downloads" STANDARDS_REF="$second" run checkout.sh
[[ $rc -eq 0 && $out == "$clone/downloads/$second" ]] || fail "a folder inside a working tree: got '$out' (exit $rc, $err)"

hang="$temporary_directory/hang"
mkdir -p -- "$hang"
cat >"$hang/git" <<SH
#!/usr/bin/env bash
if [[ " \$* " == *' ls-remote '* ]]; then
  echo try >>"$hang/tries"
  ((\$(grep -c . "$hang/tries") > HANGS)) || exec sleep 60
fi
exec "$(command -v git)" "\$@"
SH
cat >"$hang/timeout" <<SH
#!/usr/bin/env bash
echo "\$1" >>"$hang/limits"
shift
exec "$(command -v timeout)" 1 "\$@"
SH
chmod +x "$hang/git" "$hang/timeout"
hanging() {
  new_job "hang-$1"
  : >"$hang/tries"
  : >"$hang/limits"
  HANGS="$1" PATH="$hang:$PATH" STANDARDS_REF=main run resolve.sh
}

hanging 1
[[ $rc -eq 0 && $out == "$second" ]] || fail "ls-remote hangs once: got '$out' (exit $rc, $err)"
[[ "$(<"$hang/limits")" == $'15\n15' ]] || fail "ls-remote hangs once: limits of the tries were $(<"$hang/limits")"

hanging 3
[[ $rc -ne 0 && -z $out && $err == *"git ls-remote of standards main failed after 3 tries (exit 124)"* ]] ||
  fail "ls-remote always hangs: got '$out' (exit $rc, $err)"
[[ "$(<"$hang/limits")" == $'15\n15\n15' ]] || fail "ls-remote always hangs: limits of the tries were $(<"$hang/limits")"

fetching="$temporary_directory/fetching"
mkdir -p -- "$fetching"
cat >"$fetching/git" <<SH
#!/usr/bin/env bash
case " \$* " in
  *' ls-remote '*) echo ls-remote >>"$fetching/calls" ;;
  *' fetch '*)
    echo fetch >>"$fetching/calls"
    if ((\$(grep -c fetch "$fetching/calls") <= FAILS)); then
      [[ \$FAULT != late ]] || exec sleep 60
      [[ \$FAULT != refused ]] || exit 128
    fi
    [[ \$FAULT != slow ]] || sleep 0.5
    ;;
esac
exec "$(command -v git)" "\$@"
SH
cp -- "$hang/timeout" "$fetching/timeout"
chmod +x "$fetching/git"
fetching() {
  new_job "fetching-$1-$2-${3//\//%}"
  : >"$fetching/calls"
  FAULT="$1" FAILS="$2" PATH="$fetching:$PATH" STANDARDS_REF="$3" run checkout.sh
  calls="$(paste -sd' ' "$fetching/calls")"
}
left_over() { find "$RUNNER_TEMP/ci-workflows-standards" -maxdepth 1 -name 'fetch.*'; }

for fault in 'none 0 fetch' 'slow 0 fetch' 'late 1 fetch ls-remote fetch' 'refused 1 fetch ls-remote fetch' \
  'refused 2 fetch ls-remote fetch fetch'; do
  read -r kind fails expected <<<"$fault"
  fetching "$kind" "$fails" main
  [[ $rc -eq 0 && $out == "$RUNNER_TEMP/ci-workflows-standards/$second" ]] ||
    fail "branch fetch $kind $fails: got '$out' (exit $rc, $err)"
  [[ "$(git -C "$out" rev-parse HEAD)" == "$second" ]] || fail "branch fetch $kind $fails: HEAD is not $second"
  [[ "$(<"$RUNNER_TEMP/ci-workflows-standards/ref-main")" == "$second" ]] || fail "branch fetch $kind $fails: commit not saved"
  [[ $calls == "$expected" ]] || fail "branch fetch $kind $fails: git calls were '$calls', want '$expected'"
  [[ -z "$(left_over)" ]] || fail "branch fetch $kind $fails: left $(left_over)"
done

fetching refused 9 main
[[ $rc -ne 0 && -z $out && $err == *"git fetch of standards $second failed after 3 tries (exit 128)"* ]] ||
  fail "branch fetch always refused: got '$out' (exit $rc, $err)"
[[ ! -e $RUNNER_TEMP/ci-workflows-standards/$second ]] || fail "branch fetch always refused: a checkout was published"

new_job reuse
STANDARDS_REF=main run checkout.sh
bare="$temporary_directory/bare"
mkdir -p -- "$bare"
for tool in bash dirname git mkdir; do ln -s "$(command -v "$tool")" "$bare/$tool"; done
PATH="$bare" STANDARDS_REF=main STANDARDS_URL="file://$temporary_directory/absent" run checkout.sh
[[ $rc -eq 0 && $out == "$RUNNER_TEMP/ci-workflows-standards/$second" ]] ||
  fail "a checkout that exists needs more tools than before: got '$out' (exit $rc, $err)"

# git fetch takes this tag for the missing branch, because it also tries the name below refs/tags/.
git -C "$upstream" tag refs/heads/absent "$first"
fetching none 0 absent
[[ $rc -ne 0 && -z $out && $err == *"has no branch absent"* ]] || fail "a tag was taken for a branch: got '$out' (exit $rc, $err)"

git -C "$upstream" branch feat/x "$first"
fetching none 0 feat/x
[[ $rc -eq 0 && $out == *"/$first" && $calls == fetch ]] || fail "branch with a slash: got '$out' (exit $rc, $calls, $err)"

if ((failures > 0)); then
  printf '%d download-standards test(s) failed\n' "$failures"
  exit 1
fi
echo 'download-standards tests passed'
