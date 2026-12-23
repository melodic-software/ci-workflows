# shellcheck shell=bash
# shellcheck disable=SC2154 # run.sh sets pr_response, TITLE_MODE and REQUIRE_SCOPE.

OWN_CONVENTION=docs/conventions/source-control.yaml
ORG_CONVENTION=components/commit-convention/commit-convention.yml

convention_pattern() {
  # shellcheck disable=SC2016 # The backticks are a literal value of the file.
  yq -p=yaml -o=json '.' | jq -r '
    [.pr_title_pattern, .subject_pattern]
    | map(select(. != null and . != "Same as `subject_pattern`."))
    | (first // "") | tostring | select(. != "Conventional Commits")'
}

is_posix_ere() {
  local status=0
  [[ "$1" != *'(?'* && ! "$1" =~ \\[a-zA-Z0-9] ]] || return 1
  # shellcheck disable=SC2319 # Status 2 is an invalid expression; 1 is only "no match".
  [[ '' =~ $1 ]] 2>/dev/null || status=$?
  [[ "$status" -ne 2 ]]
}

# shellcheck disable=SC2016 # The backticks are Markdown code spans in a message.
set_type_rule() {
  local alternation="$1" scope='(\([^)]+\))?' scope_hint
  scope_hint='an optional scope may follow the type, e.g. `feat(api): add the widget endpoint`'
  if [[ "$REQUIRE_SCOPE" == true ]]; then
    scope='\([^)]+\)'
    scope_hint='a scope is REQUIRED, e.g. `feat(api): add the widget endpoint`'
  fi
  title_regex="^((${alternation})${scope}!?: +|Revert \")[^[:space:]]"
  title_fault='does not follow Conventional Commits'
  title_fix="Expected \"<type>: <subject>\" with a non-empty subject; allowed types: ${alternation//|/, }. ${scope_hint} A breaking change marks the type with \"!\"."
}

set_convention_rule() {
  local pattern="$1" file="$2"
  local type_form='^\^\(?\(([a-z]+(\|[a-z]+)*)\)\(\\\(\.\+\\\)\)\?!\?: \.\+(\|Merge \.\+\|Revert "\.\+\))?$'
  if [[ "$pattern" =~ $type_form ]]; then
    set_type_rule "${BASH_REMATCH[1]}"
  else
    title_regex="$pattern"
    title_fault="does not match the title pattern in ${file}"
    title_fix="Expected: $(escape_annotation "$pattern")"
  fi
}

resolve_title_rule() {
  local pattern standards
  if [[ -n "${TYPES+set}" ]]; then
    pattern="$(tr ',' '\n' <<<"$TYPES" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' | paste -sd '|' - || true)"
    if [[ -z "$pattern" ]]; then
      echo '::error::check-contract: types is empty; list at least one allowed Conventional Commits type'
      return 1
    fi
    set_type_rule "$pattern"
    return
  fi

  if pattern="$(jq -r '.data.repository.convention.text // ""' <"$pr_response" | convention_pattern 2>/dev/null)" && is_posix_ere "$pattern"; then
    if [[ -n "$pattern" ]]; then
      set_convention_rule "$pattern" "$OWN_CONVENTION"
      return
    fi
  else
    echo "::warning::check-contract: ${OWN_CONVENTION} on the base branch is not valid YAML, or its title pattern is not a POSIX extended regular expression, so the organization's rule applies. Fix: correct that file, for example [0-9] in place of \\d."
  fi

  if ! standards="$(GITHUB_STEP_SUMMARY='' bash "${BASH_SOURCE[0]%/*}/../../download-standards/checkout.sh")" ||
    ! pattern="$(convention_pattern <"${standards}/${ORG_CONVENTION}")" || [[ -z "$pattern" ]] || ! is_posix_ere "$pattern"; then
    echo "::error::check-contract: could not read the title rule from ${ORG_CONVENTION} of melodic-software/standards. Fix: re-run this job; if it fails again, repair that file. Not a fix: listing the types in checks.prContract.types."
    return 1
  fi
  set_convention_rule "$pattern" "melodic-software/standards ${ORG_CONVENTION}"
}

title_follows_rule() {
  [[ "$TITLE_MODE" == off || "$1" =~ $title_regex ]]
}

title_problem() {
  printf '%s: "%s". %s' "$title_fault" "$(escape_annotation "$1")" "$title_fix"
}
