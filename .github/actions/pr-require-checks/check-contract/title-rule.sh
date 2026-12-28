# shellcheck shell=bash

OWN_AUTOMATION=automation.json
OWN_CONVENTION=docs/conventions/source-control.yaml
ORG_CONVENTION=components/commit-convention/commit-convention.yml

automation_convention_pattern() {
  jq -r '
    if type != "object" then error("expected JSON object")
    else
      [.conventions.sourceControl.prTitlePattern, .conventions.sourceControl.subjectPattern]
      | map(select(type == "string" and length > 0 and . != "Same as `subject_pattern`."))
      | (first // "") | select(. != "Conventional Commits")
    end'
}

convention_pattern() {
  yq -p=yaml -o=json '.' | jq -r '
    [.pr_title_pattern, .subject_pattern]
    | map(select(. != null and . != "Same as `subject_pattern`."))
    | (first // "") | tostring | select(. != "Conventional Commits")'
}

is_posix_ere() {
  local or_empty="^\$|$1"
  [[ "$1" != *'(?'* && ! "$1" =~ \\[a-zA-Z0-9] && '' =~ $or_empty ]] 2>/dev/null
}

set_type_rule() {
  local alternation="$1" scope='(\([^)]+\))?' scope_hint
  scope_hint="an optional scope may follow the type, e.g. \`feat(api): add the widget endpoint\`"
  if [[ "${REQUIRE_SCOPE:-false}" == true ]]; then
    scope='\([^)]+\)'
    scope_hint="a scope is REQUIRED, e.g. \`feat(api): add the widget endpoint\`"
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
    title_fix="Expected: $(escape_data "$pattern")"
  fi
}

resolve_title_rule() {
  local response="$1" pattern standards automation_text
  if [[ -n "${TYPES+set}" ]]; then
    pattern="$(tr ',' '\n' <<<"$TYPES" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' | paste -sd '|' - || true)"
    if [[ -z "$pattern" ]]; then
      echo '::error::check-contract: types is empty; list at least one allowed Conventional Commits type'
      return 1
    fi
    set_type_rule "$pattern"
    return
  fi

  automation_text="$(jq -r '.data.repository.automation.text // ""' <"$response")"
  if [[ -n "$automation_text" ]]; then
    if pattern="$(automation_convention_pattern <<<"$automation_text" 2>/dev/null)" && is_posix_ere "$pattern"; then
      if [[ -n "$pattern" ]]; then
        set_convention_rule "$pattern" "$OWN_AUTOMATION"
        return
      fi
    else
      echo "::warning::check-contract: ${OWN_AUTOMATION} on the base branch is not valid JSON, or its title pattern is not a POSIX extended regular expression, so fallback applies. Fix: correct that file, for example [0-9] in place of \\d."
    fi
  fi

  if pattern="$(jq -r '.data.repository.convention.text // ""' <"$response" | convention_pattern 2>/dev/null)" && is_posix_ere "$pattern"; then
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
  # shellcheck disable=SC2034 # outside-limit: read by resolve_section_aliases in template-sections.sh.
  resolved_standards_dir="$standards"
  set_convention_rule "$pattern" "melodic-software/standards ${ORG_CONVENTION}"
}

title_problem() {
  [[ "${TITLE_MODE:-enforce}" == off || "$1" =~ $title_regex ]] ||
    printf '%s: "%s". %s' "$title_fault" "$(escape_data "$1")" "$title_fix"
}
