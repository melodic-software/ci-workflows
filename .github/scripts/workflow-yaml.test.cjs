"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  WorkflowYamlError,
  parseWorkflow,
  parseWorkflowDocument,
} = require("./workflow-yaml.cjs");

const workflowsRoot = path.join(__dirname, "..", "workflows");

function rejects(source, expected) {
  assert.throws(
    () => parseWorkflow(source),
    (error) => {
      assert.ok(
        error instanceof WorkflowYamlError,
        `expected WorkflowYamlError, got ${error.name}: ${error.message}`,
      );
      assert.match(error.message, expected);
      return true;
    },
  );
}

test("a step sequence is enumerated positionally, not by name", () => {
  const document = parseWorkflow(`jobs:
  build:
    steps:
      - name: first
        run: echo a
      - name: first
        run: echo b
`);
  assert.deepEqual(
    document.jobs.build.steps.map((step) => step.run),
    ["echo a", "echo b"],
  );
});

test("a bare hyphen opens a real sequence item", () => {
  const document = parseWorkflow(`steps:
  -
    name: appended
    run: echo a
`);
  assert.deepEqual(document.steps, [{ name: "appended", run: "echo a" }]);
});

test("a block scalar is one opaque string, whatever it looks like inside", () => {
  const document = parseWorkflow(`steps:
  - name: real
    run: |
      echo one
      - name: decoy
      echo two
  - name: next
    run: echo three
`);
  assert.equal(document.steps.length, 2);
  assert.equal(document.steps[0].run, "echo one\n- name: decoy\necho two\n");
  assert.equal(document.steps[1].name, "next");
});

test("block scalar chomping and folding follow the style indicator", () => {
  const document = parseWorkflow(`literal: |
  a

  b
stripped: |-
  a
kept: |+
  a


folded: >-
  a
  b

  c
more-indented: >-
  a
    b
`);
  assert.equal(document.literal, "a\n\nb\n");
  assert.equal(document.stripped, "a");
  assert.equal(document.kept, "a\n\n\n");
  assert.equal(document.folded, "a b\nc");
  assert.equal(document["more-indented"], "a\n  b");
});

test("scalars resolve under the core schema the Actions runner applies", () => {
  const document = parseWorkflow(`on: push
enabled: true
disabled: false
missing:
count: 12
padded: 007
exponent: 1e3
hex: 0x1f
version: 24.18.0
quoted: '17 * * * *'
escaped: "a\\nb"
apostrophe: 'it''s'
commented: value # trailing
hash: a#b
flow-sequence: [main, 'release/*']
flow-mapping: {}
`);
  assert.deepEqual(document, {
    on: "push",
    enabled: true,
    disabled: false,
    missing: null,
    count: 12,
    padded: 7,
    exponent: 1000,
    hex: 31,
    version: "24.18.0",
    quoted: "17 * * * *",
    escaped: "a\nb",
    apostrophe: "it's",
    commented: "value",
    hash: "a#b",
    "flow-sequence": ["main", "release/*"],
    "flow-mapping": {},
  });
});

test("a flow collection may span lines, hold comments and sit in a sequence", () => {
  const document = parseWorkflow(`on:
  push:
    branches: [ # reviewed branches
      main,

      # release branches
      'release/#*', # quoted hash
      "a]b",
    ]
    tags: [v1] # trailing
matrix:
  include:
    - { os: linux, shards: [1,
        2] }
    - {
        os: windows,
      }
  exclude: {
    os: mac
  }
after: 1
`);
  assert.deepEqual(document, {
    on: {
      push: { branches: ["main", "release/#*", "a]b"], tags: ["v1"] },
    },
    matrix: {
      include: [{ os: "linux", shards: [1, 2] }, { os: "windows" }],
      exclude: { os: "mac" },
    },
    after: 1,
  });
});

test("a quote opens a quoted span only where a value or key starts", () => {
  const document = parseWorkflow(`name: Don't stop # note
quoted: 'a # b' # note
plain: a, 'b # note
flow: [don't, 'x, y', it's] # note
keys: { "x:y": 1, 'a: b': "c:d", "e":'f' }
colon: [x:'b, c', host:'8080]
`);
  assert.deepEqual(document, {
    name: "Don't stop",
    quoted: "a # b",
    plain: "a, 'b",
    flow: ["don't", "x, y", "it's"],
    keys: { "x:y": 1, "a: b": "c:d", e: "f" },
    colon: ["x:'b", "c'", "host:'8080"],
  });
});

test("a sequence may sit at its key's own column or be indented past it", () => {
  const flush = parseWorkflow("paths:\n- a\n- b\n");
  const indented = parseWorkflow("paths:\n  - a\n  - b\n");
  assert.deepEqual(flush, indented);
  assert.deepEqual(flush.paths, ["a", "b"]);
});

test("a quoted flow key keeps its value when the colon is on the next line", () => {
  assert.deepEqual(
    parseWorkflow('env: {"MESSAGE" # note\n  :"hello # world"}\n'),
    {
      env: { MESSAGE: "hello # world" },
    },
  );
});

test("every workflow in this repository parses to the same shape it is read as", () => {
  const files = fs
    .readdirSync(workflowsRoot)
    .filter((name) => /\.ya?ml$/u.test(name));
  assert.ok(files.length > 0, "the workflows directory must not be empty");
  for (const name of files) {
    const source = fs.readFileSync(path.join(workflowsRoot, name), "utf8");
    let document;
    try {
      document = parseWorkflow(source);
    } catch (error) {
      assert.ok(error instanceof WorkflowYamlError, `${name}: ${error.stack}`);
      continue;
    }
    assert.equal(typeof document.jobs, "object", `${name} must declare jobs`);
    for (const [jobId, job] of Object.entries(document.jobs)) {
      for (const step of job.steps ?? []) {
        assert.equal(
          typeof step,
          "object",
          `${name}: a step of '${jobId}' is not a mapping`,
        );
      }
    }
  }
});

test("constructs outside the subset are rejected rather than approximated", () => {
  rejects("a: &anchor\n  b: 1\n", /non-scalar anchor '&anchor'/u);
  rejects("a: *alias\n", /undefined alias '\*alias'/u);
  rejects("base: &b\n  a: 1\nchild:\n  <<: *b\n", /non-scalar anchor '&b'/u);
  rejects("a: !tag value\n", /unsupported node indicator/u);
  rejects("---\na: 1\n", /document markers/u);
  rejects("a: 1\n...\n", /document markers/u);
  rejects("a:\n\tb: 1\n", /tab indentation/u);
  rejects("a: 1\na: 2\n", /duplicate key 'a'/u);
  rejects("a: 'unterminated\n", /unterminated quote/u);
  rejects("a: [1, 2\n", /unclosed flow collection/u);
  rejects("[1, 2\n", /unclosed flow collection/u);
  rejects("a: [1,\nb: 2]\n", /unclosed flow collection/u);
  rejects("a:\n  - [1,\n  - 2]\n", /unclosed flow collection/u);
  rejects("a: ['1,\n  2']\n", /unterminated quote/u);
  rejects("a: [1, 2}\n", /unbalanced flow collection/u);
  rejects("a: [1] [2]\n", /text after a flow collection/u);
  rejects("a: [[1] [2]]\n", /text after a flow collection/u);
  rejects("a: [[1] 2]\n", /text after a flow collection/u);
  rejects('a: "\\q"\n', /unsupported escape/u);
});

test("a character another YAML reader ends a line at is rejected, never read as text", () => {
  for (const lineBreak of ["\r", "\u0085", "\u2028", "\u2029"]) {
    rejects(`a: 1\n# note${lineBreak}b: 2\n`, /^line 2: .*line break/u);
  }
  assert.deepEqual(parseWorkflow("a: 1\r\nb: 2\r\n"), { a: 1, b: 2 });
});

test("a line the grammar cannot place is an error, never a silent skip", () => {
  rejects("a: 1\n  stray\n", /trailing content|unexpected indentation/u);
  rejects(
    "jobs:\n  build:\n    steps:\n      - a: 1\n     misindented: 2\n",
    /trailing content|indentation/u,
  );
});

test("a mapping key is data, never a prototype assignment", () => {
  const parsed = parseWorkflow(
    "jobs:\n  a: 1\n  __proto__:\n    permissions:\n      issues: write\n  b: 2\n",
  );
  assert.deepEqual(Object.keys(parsed.jobs), ["a", "__proto__", "b"]);
  assert.ok(Object.hasOwn(parsed.jobs, "__proto__"));
  assert.equal(
    parsed.jobs.permissions,
    undefined,
    "nothing may leak onto the parent",
  );

  assert.deepEqual(
    Object.keys(parseWorkflow("jobs: {__proto__: {a: 1}, b: 2}\n").jobs),
    ["__proto__", "b"],
  );

  rejects(
    "jobs:\n  __proto__: 1\n  __proto__: 2\n",
    /duplicate key '__proto__'/u,
  );
});

const RUNNER_LIGHT_EXPR = `\${{ vars.RUNNER_ROLE_LIGHT || 'ubuntu-slim' }}`;

test("YAML 1.2 scalar anchors and aliases resolve across workflow jobs", () => {
  const document = parseWorkflow(`name: Checks
on: pull_request
jobs:
  lint:
    runs-on: &runner-light ${RUNNER_LIGHT_EXPR}
    timeout-minutes: &short-timeout 10
    steps:
      - run: echo lint
  test:
    runs-on: *runner-light # reuse anchored expression
    timeout-minutes: *short-timeout
    steps:
      - run: echo test
  audit:
    runs-on: *runner-light
    steps:
      - run: echo audit
`);
  assert.equal(document.jobs.lint["runs-on"], RUNNER_LIGHT_EXPR);
  assert.equal(document.jobs.test["runs-on"], RUNNER_LIGHT_EXPR);
  assert.equal(document.jobs.audit["runs-on"], RUNNER_LIGHT_EXPR);
  assert.equal(document.jobs.lint["timeout-minutes"], 10);
  assert.equal(document.jobs.test["timeout-minutes"], 10);
});

test("scalar anchors preserve typed, quoted, block, and literal-indicator values", () => {
  const document = parseWorkflowDocument(`---
double: &double "hello # world\\nline 2" # trailing comment
single: &single 'it''s # fine' # trailing comment
empty-str: &empty ""
zero: &zero 0
disabled: &disabled false
nothing: &nothing null
tilde: &tilde ~
literal-alias: &aliased-text '*not-an-alias'
quoted-anchor: "&not-an-anchor"
script: &setup |- # block scalar anchor
  echo one
  echo two
refs:
  double: *double
  single: *single
  empty-str: *empty
  zero: *zero
  disabled: *disabled
  nothing: *nothing
  tilde: *tilde
  literal-alias: *aliased-text
  script: *setup
`);
  assert.deepEqual(document.refs, {
    double: "hello # world\nline 2",
    single: "it's # fine",
    "empty-str": "",
    zero: 0,
    disabled: false,
    nothing: null,
    tilde: null,
    "literal-alias": "*not-an-alias",
    script: "echo one\necho two",
  });
  assert.equal(document["quoted-anchor"], "&not-an-anchor");
});

test("scalar anchors and aliases work in block sequences and flow collections", () => {
  const document = parseWorkflow(`sequence:
  - &light ubuntu-slim
  - &msg "hello: world" # colon inside quoted anchored sequence item
  - *light
  - *msg
flow-seq: [
  &expr \${{ vars.RUNNER_ROLE_LIGHT || 'ubuntu-slim' }}, # inline comment
  &quoted "a, # b",
  *expr,
  *quoted,
]
flow-map: { primary: &ver "24.21.0", secondary: *ver }
reused:
  runner: *light
  version: *ver
`);
  assert.deepEqual(document.sequence, [
    "ubuntu-slim",
    "hello: world",
    "ubuntu-slim",
    "hello: world",
  ]);
  assert.deepEqual(document["flow-seq"], [
    RUNNER_LIGHT_EXPR,
    "a, # b",
    RUNNER_LIGHT_EXPR,
    "a, # b",
  ]);
  assert.deepEqual(document["flow-map"], {
    primary: "24.21.0",
    secondary: "24.21.0",
  });
  assert.deepEqual(document.reused, {
    runner: "ubuntu-slim",
    version: "24.21.0",
  });
});

test("block scalars and anchored block scalars resolve cleanly inside sequences", () => {
  const document = parseWorkflow(`paths:
  - &path >-
    src/**
  - *path
values:
  - &empty |
  - *empty
scripts:
  - |
    echo one
    echo two
nested:
  -
    &nested |-
      line a
  - *nested
`);
  assert.deepEqual(document.paths, ["src/**", "src/**"]);
  assert.deepEqual(document.values, ["", ""]);
  assert.deepEqual(document.scripts, ["echo one\necho two\n"]);
  assert.deepEqual(document.nested, ["line a", "line a"]);
  rejects(
    "a:\n  - &dup |\n    one\n  - &dup |\n    two\n",
    /duplicate anchor '&dup'/u,
  );
});

test("anchor registries are isolated per document and safe for prototype property names", () => {
  const first = parseWorkflow(`a: &__proto__ proto-value
b: &constructor ctor-value
c: *__proto__
d: *constructor
`);
  assert.deepEqual(first, {
    a: "proto-value",
    b: "ctor-value",
    c: "proto-value",
    d: "ctor-value",
  });
  rejects("x: *__proto__\n", /undefined alias '\*__proto__'/u);
});

test("invalid, undefined, duplicate, circular, non-scalar anchors and merge keys fail closed", () => {
  rejects("a: *missing\n", /undefined alias '\*missing'/u);
  rejects("a: *later\nb: &later value\n", /undefined alias '\*later'/u);
  rejects("a: &dup one\nb: &dup two\n", /duplicate anchor '&dup'/u);
  rejects("a: &dup |\n  one\nb: &dup |\n  two\n", /duplicate anchor '&dup'/u);
  rejects("a: &loop *loop\n", /circular alias '\*loop' in anchor '&loop'/u);
  rejects(
    "a: &first one\nb: &second *first\n",
    /anchor '&second' cannot alias '\*first'/u,
  );
  rejects(
    "a: &one &two value\n",
    /multiple anchors on a single scalar are not supported/u,
  );
  rejects("a: &list [1, 2]\n", /non-scalar anchor '&list'/u);
  rejects("a: &map { b: 1 }\n", /non-scalar anchor '&map'/u);
  rejects("items: [&list [1, 2]]\n", /non-scalar anchor '&list'/u);
  rejects("items:\n  - &item\n    a: 1\n", /non-scalar anchor '&item'/u);
  rejects("a: &empty\nb: 1\n", /non-scalar anchor '&empty'/u);
  rejects(
    "base: &b scalar\nchild:\n  <<: *b\n",
    /merge keys are not supported/u,
  );
  rejects(
    "base: &b scalar\nchild: { <<: *b }\n",
    /merge keys are not supported/u,
  );
  rejects("a: &\n", /invalid anchor '&'/u);
  rejects("a: *\n", /invalid alias '\*'/u);
  rejects("a: *one two\n", /invalid alias '\*one two'/u);
  rejects("a: &bad,name value\n", /invalid anchor/u);
  rejects("&k foo: 1\n", /anchored mapping keys are not supported/u);
  rejects("a: &k foo\n*k: 1\n", /aliased mapping keys are not supported/u);
  rejects("a: { &k foo: 1 }\n", /anchored mapping keys are not supported/u);
  rejects(
    "a: &k foo\nb: { *k: 1 }\n",
    /aliased mapping keys are not supported/u,
  );
});
