def is_partial_parse_warning:
  type == "object"
  and .level == "warn"
  and .rule_id == null
  and (.path | type == "string" and test("\\S"))
  and (.type | type == "array" and length == 2
    and .[0] == "PartialParsing" and (.[1] | type == "array"));

{
  version: "2.1.0",
  runs: [{
    tool: {driver: {name: "Opengrep"}},
    properties: {fingerprint: $fingerprint, complete: all(.errors[]; is_partial_parse_warning)},
    results: [.results[] | {message: {text: "See the private scan summary."}}]
  }]
}
