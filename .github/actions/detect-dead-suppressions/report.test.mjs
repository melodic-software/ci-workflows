import assert from "node:assert/strict";
import { test } from "node:test";

import { issueBody } from "./report.mjs";

const dead = (count) =>
  Array.from({ length: count }, (_, index) => ({
    tool: "ShellCheck",
    path: "a.sh",
    line: index + 1,
    rule: "SC2086",
  }));

test("the issue names location, rule, fix and what is not a fix", () => {
  const body = issueBody([
    ...dead(1),
    {
      tool: "zizmor",
      path: ".github/zizmor.yaml",
      line: 4,
      rule: "dangerous-triggers",
      entry: "gone.yml",
    },
  ]);
  assert.match(body, /^- `a\.sh:1`: ShellCheck `SC2086`$/mu);
  assert.match(
    body,
    /^- `\.github\/zizmor\.yaml:4`: zizmor `dangerous-triggers` for `gone\.yml`$/mu,
  );
  assert.match(body, /^## Fix\n\nRemove each listed rule/mu);
  assert.match(body, /keep other settings in the same comment, such as `shell=` or `source=`/u);
  assert.match(body, /^Not a fix: /mu);
  assert.doesNotMatch(body, /more, listed in the log/u);
});

test("a long list is cut and says where the rest is", () => {
  const body = issueBody(dead(103));
  assert.equal(body.match(/^- `a\.sh/gmu).length, 100);
  assert.match(body, /^- 3 more, listed in the log of the run below$/mu);
});
