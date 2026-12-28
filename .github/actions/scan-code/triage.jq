{
  version: "2.1.0",
  runs: [{
    tool: {driver: {name: "Opengrep"}},
    properties: {fingerprint: $fingerprint, complete: (.errors | length == 0)},
    results: [.results[] | {message: {text: "See the private scan summary."}}]
  }]
}
