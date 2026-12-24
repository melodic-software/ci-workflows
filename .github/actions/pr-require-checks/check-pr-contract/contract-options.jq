if (.checks != null) and (.checks | type != "object") then
  error("checks must be a JSON object")
elif (.checks.prContract == null) then
  {}
elif (.checks.prContract | type != "object") then
  error("checks.prContract must be a JSON object")
else
  .checks.prContract as $c |
  [
    "draft",
    "exemptAuthors",
    "enforceHoldLabel",
    "allowForks",
    "holdLabel",
    "titleMode",
    "types",
    "requireScope",
    "doNotMergeLabel",
    "linkageLabel",
    "linkageMode",
    "issueRefPattern",
    "rateLimitWaitSeconds"
  ] as $supported |
  ($c | keys - $supported) as $unknown |
  (if $c | has("prTemplatePath") then
    ". prTemplatePath was removed, because the check reads the template that GitHub shows for a new pull request"
  else "" end) as $removed |
  if ($unknown | length) > 0 then
    error("checks.prContract contains unsupported key(s): " + ($unknown | join(", ")) + "; supported keys: " + ($supported | join(", ")) + $removed)
  else
    def option($k; valid; $rule):
      if $c | has($k) then
        $c[$k] | if valid then . else error("checks.prContract." + $k + " must be " + $rule) end
      else null end;
    def is_text: type == "string" and length > 0;
    def non_empty_str($k): option($k; is_text; "a non-empty string");
    def bool_val($k): option($k; type == "boolean"; "a boolean");
    def str_array_csv($k):
      option($k; type == "array" and all(.[]; is_text); "an array of non-empty strings")
      | if . == null then null else join(",") end;
    def enum_val($k; $allowed):
      option($k; type == "string" and IN($allowed[]); "one of " + ($allowed | join(", ")));
    def rate_wait:
      option(
        "rateLimitWaitSeconds";
        type == "number" and floor == . and . >= 0 and . <= 3600;
        "an integer from 0 to 3600"
      );
    {
      "draft": enum_val("draft"; ["allow", "refuse"]),
      "exempt-authors": str_array_csv("exemptAuthors"),
      "enforce-hold-label": bool_val("enforceHoldLabel"),
      "allow-forks": bool_val("allowForks"),
      "hold-label": non_empty_str("holdLabel"),
      "title-mode": enum_val("titleMode"; ["enforce", "off"]),
      "types": str_array_csv("types"),
      "require-scope": bool_val("requireScope"),
      "do-not-merge-label": non_empty_str("doNotMergeLabel"),
      "linkage-label": non_empty_str("linkageLabel"),
      "linkage-mode": enum_val("linkageMode"; ["advisory", "enforce", "off"]),
      "issue-ref-pattern": non_empty_str("issueRefPattern"),
      "rate-limit-wait-seconds": rate_wait
    } | with_entries(select(.value != null))
  end
end
