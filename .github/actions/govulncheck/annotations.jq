include "workflow-command" {"search": "../_shared"};

def symbol:
  if (.receiver // "") == "" then "\(.package).\(.function)" else "\(.package).\(.receiver).\(.function)" end;

def nearest_own_call:
  .[-1].module as $scanned_module
  | first(.[] | select(.module == $scanned_module))
  | (if (.position.filename // "") == "" then symbol else "\(.position.filename):\(.position.line):\(.position.column)" end)
    + " in module \($scanned_module)";

def not_a_fix: "Not a fix: another govulncheck version or database, or skipping this job.";

def removal($scan):
  "remove every call that reaches the vulnerable functions. `\($scan)` shows one call for each function; run it again after each removal until it shows none.";

def semver_order:
  capture("^v(?<release>[0-9.]+)(-(?<prerelease>[^+]+))?")
  | [
      (.release | split(".") | map(tonumber)),
      .prerelease == null,
      ((.prerelease // "") | split(".") | map(tonumber? // .))
    ];

def highest_fix: map(.fixed_version // empty) | max_by(semver_order);

def versions($current; $fixed; $highest):
  "is at \($current); fixed in \($fixed)\(if $fixed == $highest then "" else "; other findings for it need \($highest)" end).";

def remedy($module; $current; $fixed; $highest):
  if $fixed == null then
    "Module \($module) is at \($current); no fixed version is known. Fix: use another module, or \(removal("govulncheck ./..."))"
  elif $module == "stdlib" then
    ($current | ltrimstr("v")) as $current
    | ($highest | ltrimstr("v")) as $highest
    | "The Go standard library \(versions($current; $fixed | ltrimstr("v"); $highest)) Fix: set Go \($highest) or later in the file that go-version-file names (for go.mod, run `go get go@\($highest)`), or \(removal("GOTOOLCHAIN=go\($current) govulncheck ./..."))"
  else
    "Module \($module) \(versions($current; $fixed; $highest)) Fix: run `go get \($module)@\($highest) && go mod tidy` in the module directory (if go.mod replaces this module, change the version in the replace line instead), or \(removal("govulncheck ./..."))"
  end;

def annotation($highest):
  .osv as $id
  | .trace[0] as $vulnerable
  | "\(.trace | nearest_own_call) reaches a function with the known vulnerability \($id) (https://pkg.go.dev/vuln/\($id)): \($vulnerable | symbol). \(remedy($vulnerable.module; $vulnerable.version; .fixed_version; $highest)) \(not_a_fix)"
  | "::error title=govulncheck \($id)::\(data)";

def reachable_annotations:
  [.results[] | select(.level == "error") | .ruleId] as $ids
  | [(.properties.findings // [])[] | select((.trace[0].function // "") != "")] as $reachable
  | if ($reachable | map(.osv) | unique) != ($ids | unique) then
      error("the error results and the reachable findings name different vulnerabilities")
    else
      $reachable
      | group_by(.trace[0].module)[]
      | highest_fix as $highest
      | group_by(.osv)[]
      | min_by(.trace | length)
      | annotation($highest)
    end;
