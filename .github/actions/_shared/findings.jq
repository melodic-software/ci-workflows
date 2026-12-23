def plural($count; $one; $many): "\($count) \(if $count == 1 then $one else $many end)";

def code:
  gsub("[\r\n]+"; " ")
  | gsub("\\|"; "\\|")
  | ([scan("`+") | length] | max // 0) as $longest
  | ("`" * ($longest + 1)) as $fence
  | if $longest > 0 then "\($fence) \(.) \($fence)" else "\($fence)\(.)\($fence)" end;

def place($commit; $path; $line):
  "[\("\($path):\($line)" | code)](\(env.GITHUB_SERVER_URL)/\(env.GITHUB_REPOSITORY)/blob/\($commit)/\($path | split("/") | map(@uri) | join("/"))#L\($line))";

def rows($max):
  (.[:$max][] | "| \(join(" | ")) |"),
  (if length > $max then "\n\(length - $max) more are not shown." else empty end);
