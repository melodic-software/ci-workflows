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
    def non_empty_str($k):
      if ($c | has($k)) then
        if ($c[$k] | type == "string") and ($c[$k] | length > 0) then $c[$k]
        else error("checks.prContract." + $k + " must be a non-empty string")
        end
      else null end;
    def bool_val($k):
      if ($c | has($k)) then
        if ($c[$k] | type == "boolean") then $c[$k]
        else error("checks.prContract." + $k + " must be a boolean")
        end
      else null end;
    def str_array_csv($k):
      if ($c | has($k)) then
        if ($c[$k] | type == "array") and ([$c[$k][] | (type == "string") and (length > 0)] | all) then
          ($c[$k] | join(","))
        else error("checks.prContract." + $k + " must be an array of non-empty strings")
        end
      else null end;
    def enum_val($k; $allowed):
      if ($c | has($k)) then
        if ($c[$k] | type == "string") and ($allowed | index($c[$k]) != null) then $c[$k]
        else error("checks.prContract." + $k + " must be one of " + ($allowed | join(", ")))
        end
      else null end;
    def rate_wait:
      if ($c | has("rateLimitWaitSeconds")) then
        if ($c.rateLimitWaitSeconds | type == "number") and (($c.rateLimitWaitSeconds | floor) == $c.rateLimitWaitSeconds) and ($c.rateLimitWaitSeconds >= 0) and ($c.rateLimitWaitSeconds <= 3600) then
          $c.rateLimitWaitSeconds
        else error("checks.prContract.rateLimitWaitSeconds must be an integer from 0 to 3600")
        end
      else null end;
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
