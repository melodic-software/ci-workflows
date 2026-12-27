#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${here}/run.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

assert_contains() {
  local haystack="$1" needle="$2" label="$3"
  if [[ "${haystack}" != *"${needle}"* ]]; then
    echo "FAIL (${label}): expected '${needle}' in:" >&2
    echo "${haystack}" >&2
    exit 1
  fi
}

expect_pass() {
  local file="$1" out="$2" sum="$3"
  shift 3
  env \
    "PREVIEW_FILE=${file}" \
    "GITHUB_OUTPUT=${out}" \
    "GITHUB_STEP_SUMMARY=${sum}" \
    "$@" bash "${script}" >/dev/null
}

expect_block() {
  local label="$1" file="$2" out="$3" sum="$4"
  shift 4
  local rc=0
  env \
    "PREVIEW_FILE=${file}" \
    "GITHUB_OUTPUT=${out}" \
    "GITHUB_STEP_SUMMARY=${sum}" \
    "$@" bash "${script}" >/dev/null 2>&1 || rc=$?
  if [[ "${rc}" -eq 0 ]]; then
    echo "FAIL (${label}): expected gate to block" >&2
    exit 1
  fi
}

echo "case: no-changes mode passes on same-only preview"
cat >"${tmp}/same.json" <<'EOF'
{"steps":[{"op":"same","urn":"urn:pulumi:prod::stack::res::a"}],"changeSummary":{"same":1}}
EOF
out1="${tmp}/out1"
sum1="${tmp}/sum1"
expect_pass "${tmp}/same.json" "${out1}" "${sum1}" MODE=no-changes
assert_contains "$(cat "${out1}")" "ok=true" "case1 ok"
assert_contains "$(cat "${out1}")" "destructive-count=0" "case1 count"

echo "case: no-changes mode blocks update"
cat >"${tmp}/update.json" <<'EOF'
{"steps":[{"op":"update","urn":"urn:pulumi:prod::stack::res::a"}],"changeSummary":{"update":1}}
EOF
out2="${tmp}/out2"
sum2="${tmp}/sum2"
expect_block "case2" "${tmp}/update.json" "${out2}" "${sum2}" MODE=no-changes
assert_contains "$(cat "${out2}")" "ok=false" "case2 ok=false"
assert_contains "$(cat "${sum2}")" "| update | urn:pulumi:prod::stack::res::a |" "case2 summary"

echo "case: up mode allows create, update, read, import, and same"
cat >"${tmp}/non-destructive.json" <<'EOF'
{"steps":[{"op":"same","urn":"u1"},{"op":"create","urn":"u2"},{"op":"update","urn":"u3"},{"op":"read","urn":"u4"},{"op":"import","urn":"u5"}],"changeSummary":{"same":1,"create":1,"update":1}}
EOF
out3="${tmp}/out3"
sum3="${tmp}/sum3"
expect_pass "${tmp}/non-destructive.json" "${out3}" "${sum3}" MODE=up
assert_contains "$(cat "${out3}")" "ok=true" "case3 ok"

echo "case: up mode blocks delete by default and reports destructive-count"
cat >"${tmp}/delete.json" <<'EOF'
{"steps":[{"op":"delete","urn":"urn:pulumi:prod::stack::res::old"}],"changeSummary":{"delete":1}}
EOF
out4="${tmp}/out4"
sum4="${tmp}/sum4"
expect_block "case4" "${tmp}/delete.json" "${out4}" "${sum4}" MODE=up
assert_contains "$(cat "${out4}")" "destructive-count=1" "case4 count"
assert_contains "$(cat "${sum4}")" "## Deploy blocked" "case4 summary"

echo "case: up mode with allow-destructive permits delete and replace"
out5="${tmp}/out5"
sum5="${tmp}/sum5"
expect_pass "${tmp}/delete.json" "${out5}" "${sum5}" MODE=up ALLOW_DESTRUCTIVE=true
assert_contains "$(cat "${out5}")" "ok=true" "case5 ok"
assert_contains "$(cat "${out5}")" "destructive-count=1" "case5 count"
assert_contains "$(cat "${sum5}")" "## Destructive preview allowed" "case5 summary"

echo "case: maybeCorrupt is blocked even with allow-destructive"
cat >"${tmp}/corrupt.json" <<'EOF'
{"steps":[{"op":"same","urn":"u1"}],"changeSummary":{"same":1},"maybeCorrupt":true}
EOF
out6="${tmp}/out6"
sum6="${tmp}/sum6"
expect_block "case6" "${tmp}/corrupt.json" "${out6}" "${sum6}" MODE=up ALLOW_DESTRUCTIVE=true
assert_contains "$(cat "${sum6}")" "maybeCorrupt" "case6 summary"
if [[ "$(cat "${sum6}")" == *"allow_destructive=true"* ]]; then
  echo "FAIL (case6): maybeCorrupt should not suggest allow_destructive=true" >&2
  exit 1
fi

echo "case: changeSummary-only destructive op blocks even with empty steps"
cat >"${tmp}/summary-only.json" <<'EOF'
{"steps":[],"changeSummary":{"delete":2}}
EOF
out7="${tmp}/out7"
sum7="${tmp}/sum7"
expect_block "case7" "${tmp}/summary-only.json" "${out7}" "${sum7}" MODE=up REQUIRE_NON_EMPTY_STEPS=false
assert_contains "$(cat "${out7}")" "destructive-count=2" "case7 count"

echo "case: empty steps allowed when require-non-empty-steps is false"
cat >"${tmp}/empty.json" <<'EOF'
{"steps":[],"changeSummary":{}}
EOF
out8="${tmp}/out8"
sum8="${tmp}/sum8"
expect_pass "${tmp}/empty.json" "${out8}" "${sum8}" MODE=up REQUIRE_NON_EMPTY_STEPS=false
assert_contains "$(cat "${out8}")" "ok=true" "case8 ok"

echo "case: unknown op blocked even with allow-destructive"
cat >"${tmp}/unknown-op.json" <<'EOF'
{"steps":[{"op":"mystery","urn":"u1"}],"changeSummary":{}}
EOF
out9="${tmp}/out9"
sum9="${tmp}/sum9"
expect_block "case9" "${tmp}/unknown-op.json" "${out9}" "${sum9}" MODE=up ALLOW_DESTRUCTIVE=true

echo "case: malformed array op is rejected instead of matching jq subarray index"
cat >"${tmp}/array-op.json" <<'EOF'
{"steps":[{"op":["same"],"urn":"u1"}],"changeSummary":{}}
EOF
out10="${tmp}/out10"
sum10="${tmp}/sum10"
expect_block "case10" "${tmp}/array-op.json" "${out10}" "${sum10}" MODE=no-changes

echo "case: URN containing newline and workflow command is sanitized and wrapped in stop-commands"
cat >"${tmp}/inject.json" <<'EOF'
{"steps":[{"op":"delete","urn":"urn:a\n::error::spoofed|cell"}],"changeSummary":{"delete":1}}
EOF
out11="${tmp}/out11"
sum11="${tmp}/sum11"
rc11=0
stdout11="$(env "PREVIEW_FILE=${tmp}/inject.json" "GITHUB_OUTPUT=${out11}" "GITHUB_STEP_SUMMARY=${sum11}" MODE=up bash "${script}" 2>&1)" || rc11=$?
[[ "${rc11}" -ne 0 ]] || {
  echo "FAIL (case11): expected inject preview to block" >&2
  exit 1
}
assert_contains "${stdout11}" "::stop-commands::" "case11 stop-commands"
assert_contains "$(cat "${sum11}")" 'urn:a ::error::spoofed\|cell' "case11 sanitized cell"

echo "check-pulumi-preview-gate: all tests passed"
