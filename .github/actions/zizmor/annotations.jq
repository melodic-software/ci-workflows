include "workflow-command" {"search": "../_shared"};

.[]
| select(.ignored | not)
| ((.locations | map(select(.symbolic.kind == "Primary"))) + .locations)[0] as $at
| ($at.symbolic.key.Local.verbatim_path // "") as $path
| ($at.concrete.location.start_point.row + 1) as $line
| "zizmor \(.ident) (\(.determinations.severity | ascii_downcase))" as $title
| "::error "
  + if $path == "" then "title=\($title | property)"
    elif $annotate == "true" then "file=\($path | property),line=\($line),title=\($title | property)"
    else "title=\("\($title) \($repository):\($path):\($line)" | property)" end
  + "::\("\(.desc) \(.url)" | data)"
