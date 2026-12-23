def data: gsub("%"; "%25") | gsub("\r"; "%0D") | gsub("\n"; "%0A");

def symbol:
  if (.receiver // "") == "" then "\(.package).\(.function)" else "\(.package).\(.receiver).\(.function)" end;

def nearest_own_call:
  .[-1].module as $scanned_module
  | first(.[] | select(.module == $scanned_module))
  | (if (.position.filename // "") == "" then symbol else "\(.position.filename):\(.position.line):\(.position.column)" end)
    + " in module \($scanned_module)";

def not_a_fix: "Not a fix: another govulncheck version or database, or skipping this job.";

def removal: "remove every call that reaches the vulnerable functions (`govulncheck ./...` lists them)";

def upgrade_target: "With several findings for the same module, use the highest fixed version.";

def remedy($module; $version; $fixed):
  if $fixed == "" then
    "Module \($module) is at \($version); no fixed version is known. Fix: \(removal), for example by using another module."
  elif $module == "stdlib" then
    ($fixed | ltrimstr("v")) as $go
    | "The Go standard library is at \($version | ltrimstr("v")); fixed in \($go). \(upgrade_target) Fix: set Go \($go) or later in the file that go-version-file names (for go.mod, run `go get go@\($go)`), or \(removal)."
  else
    "Module \($module) is at \($version); fixed in \($fixed). \(upgrade_target) Fix: run `go get \($module)@\($fixed) && go mod tidy` in the module directory, or \(removal)."
  end;

def annotation:
  .osv as $id
  | .trace[0] as $vulnerable
  | "\(.trace | nearest_own_call) reaches a function with the known vulnerability \($id) (https://pkg.go.dev/vuln/\($id)): \($vulnerable | symbol). \(remedy($vulnerable.module; $vulnerable.version; .fixed_version // "")) \(not_a_fix)"
  | "::error title=govulncheck \($id)::\(data)";

def reachable_annotations($ids):
  [.[].finding | values | select((.trace[0].function // "") != "")] as $reachable
  | if ($reachable | map(.osv) | unique) != ($ids | unique) then
      error("the SARIF errors and the reachable findings name different vulnerabilities")
    else
      $reachable | group_by([.osv, .trace[0].module])[] | min_by(.trace | length) | annotation
    end;
