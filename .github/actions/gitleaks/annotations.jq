include "workflow-command" {"search": "../_shared"};

.runs[].results[]
| "::error file=\((.locations[0].physicalLocation.artifactLocation.uri // "") | tostring | property),line=\((.locations[0].physicalLocation.region.startLine // 1) | tostring | property)::Secret detected by Gitleaks (rule: \((.ruleId // "unknown") | tostring | data))\(
    (.partialFingerprints.commitSha // "") | tostring | if . == "" then "" else " in commit \(data)" end
  )."
