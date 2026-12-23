def strings_only: type == "array" and length > 0 and all(.[]; type == "string" and length > 0);

def by_capability: type == "object" and length > 0 and all(.[]; strings_only);

def checked_list:
  if type == "object" and (keys == ["everyRepository", "repositories", "settings"])
    and (.everyRepository | by_capability) and (.settings | by_capability)
    and (.repositories | type == "object" and all(.[]; by_capability))
  then . else error("the list of owner paths does not have its expected form") end;

def glob_regex:
  "^" + ([match("\\*\\*/|\\*\\*|\\*|[^*]+"; "g").string
    | if . == "**/" then "(.*/)?" elif . == "**" then ".*" elif . == "*" then "[^/]*" else gsub("(?<c>[^A-Za-z0-9_/-])"; "\\\(.c)") end] | add) + "$";

def flatten_capabilities: to_entries | map(.key as $capability | .value[] | {capability: $capability, entry: .});

def rules($repository; $own):
  map(checked_list)
  | {settings: map(.settings | flatten_capabilities[]) | unique,
     paths: (map((.everyRepository, .repositories[$repository | ascii_downcase] // {}) | flatten_capabilities[])
       + ($own | map({capability: "ownerApprovalPaths in automation.json", entry: .})) | unique
       | map(.regex = (.entry | glob_regex)))};

def lists_on_base:
  .data.repository
  | select(.base.__typename == "Commit" and has("list"))
  | if .list == null then [] elif .list.isTruncated == false then [.list.text | fromjson] else empty end;

def held_paths($rules):
  [.[] as $path | $rules.paths[] | .regex as $regex | select($path | test($regex; "p"))
    | {capability, what: $path}];

def parsed_settings:
  if . == null then {}
  elif .isTruncated == false and (.text | type) == "string" then (.text | try fromjson catch "unreadable")
  else "unreadable" end;

def held_settings($rules; $before; $after; $path):
  ($before | parsed_settings) as $old | ($after | parsed_settings) as $new
  | $rules.settings
  | map((.entry / ".") as $key
      | select($new == "unreadable" or ($old | try getpath($key) catch "unreadable") != ($new | try getpath($key) catch "unreadable"))
      | {capability, what: "\(.entry) in \($path)"});

def verdict($phrase):
  if .state == "APPROVED" then "approval"
  elif .state == "CHANGES_REQUESTED" then "refusal"
  elif .state == "COMMENTED" and .lastEditedAt == null
    and ((.body // "") | split("\n")[0] // "" | gsub("^\\s+|\\s+$"; "")) == $phrase then "approval"
  else empty end;

def approvers($phrase):
  .headRefOid as $head
  | [.reviews.nodes[] | select(.commit.oid == $head and .author.__typename == "User")
      | {login: .author.login, verdict: verdict($phrase)}]
  | reduce .[] as $review ({}; .[$review.login] = $review.verdict)
  | to_entries[] | select(.value == "approval") | .key;

def readable_pull:
  type == "object" and (.number | type) == "number" and (.headRefOid | type) == "string"
  and (.changedFiles | type) == "number" and (.files.nodes | type) == "array"
  and all(.files.nodes[]; (.path | type) == "string" and (.changeType | type) == "string")
  and (.reviews.nodes | type) == "array";

def listed_pulls($number; $queued):
  .data.repository
  | if $queued then
      .mergeQueue.entries
      | select((.nodes | type) == "array" and .totalCount == (.nodes | length)
          and all(.nodes[]; (.position | type) == "number"))
      | .nodes as $entries
      | [$entries[] | select(.pullRequest.number == $number)] | select(length == 1) | .[0].position as $own
      | [$entries[] | select(.position <= $own)] | sort_by(.position) | map(.pullRequest)
    else [.pullRequest] end
  | select(all(.[]; readable_pull));
