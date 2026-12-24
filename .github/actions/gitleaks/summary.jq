include "findings" {"search": "../_shared"};

"### Secrets in the Git history\n",
"Gitleaks read \($commits | plural(.; "commit"; "commits")) and found \(
  if . == [] then "no possible secrets"
  else length | plural(.; "possible secret"; "possible secrets") end
). Findings do not fail this run.\n",
if . == [] then empty else
  "Revoke a real secret first: it stays in the history. For a false alarm, add `<commit>:<file>:<rule>:<line>` to `.gitleaksignore`.\n",
  "| Rule | Place | Date |",
  "| --- | --- | --- |",
  (sort_by(.Date, .File, .StartLine) | reverse
    | map([(.RuleID | code), place(.Commit; .File; .StartLine), .Date[:10]])
    | rows(200)),
  ""
end
