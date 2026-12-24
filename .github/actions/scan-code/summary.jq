include "findings" {"search": "../_shared"};

def rank($order): . as $value | $order | index($value) // length;
(.results
  | map({
      severity: .extra.severity,
      confidence: (.extra.metadata.confidence // "-"),
      rule: (.check_id | ltrimstr($prefix)),
      path,
      line: .start.line
    })
  | sort_by(
      (.severity | rank(["ERROR", "WARNING", "INFO"])),
      (.confidence | rank(["HIGH", "MEDIUM", "LOW"])),
      .rule, .path, .line)
  | map([.severity, .confidence, (.rule | code), place($commit; .path; .line)])
) as $findings
| ([.errors[].path // empty] | unique) as $partial
| (($tracked | split("\u0000") | map(select(. != ""))) - .paths.scanned | length) as $unread
| "### Security bugs in the code\n",
  "Opengrep \($version) read \(.paths.scanned | length | plural(.; "file"; "files")) and found \(
    if $findings == [] then "no possible bugs"
    else $findings | length | plural(.; "possible bug"; "possible bugs") end
  ). Findings do not fail this run.\n",
  if $unread == 0 then empty else
    "\($unread | plural(.; "tracked file was"; "tracked files were")) not read. By default Opengrep leaves out tests, dependencies, build output and files over 1 MB.\n"
  end,
  if $findings == [] then empty else
    "For a false alarm, add a `nosemgrep: <rule>` comment to the line.\n",
    "| Severity | Confidence | Rule | Place |",
    "| --- | --- | --- | --- |",
    ($findings | rows(200)),
    ""
  end,
  if $partial == [] then empty else
    "\($partial | length | plural(.; "file"; "files")) could only be read in part:\n",
    "| File |",
    "| --- |",
    ($partial | map([code]) | rows(50)),
    ""
  end
