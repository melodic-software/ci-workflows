include "workflow-command" {"search": "../_shared"};

.deployment.resources[]?
| select(.id | tostring | test("(^|:)0$"))
| (.urn // "" | split("::")) as $urn
| (if ($urn | length) > 3 then $urn[3:] | join("::") else "unnamed resource" end) as $name
| "::error::The provider never read the real id of \($name | data) (id \(.id | tostring | data)). Repair the state entry, then preview again."
