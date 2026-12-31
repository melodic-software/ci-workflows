import assert from "node:assert/strict";
import test from "node:test";

import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

import { parseAutomationConfig } from "./index.ts";

const validate = compileAutomationSchema();

const configWith = (server: object) => ({
  schemaVersion: 1,
  execution: {
    mcpServers: [
      {
        name: "docs",
        transport: "http",
        url: "https://mcp.example.com/",
        envSecretRefs: ["API_TOKEN"],
        ...server,
      },
    ],
  },
});

test("the schema and the parser accept headers on a hosted server", () => {
  const headers = { Authorization: "Bearer ${API_TOKEN}", "X-Plain": "a $value" };
  for (const transport of ["http", "sse"]) {
    const config = configWith({ transport, headers });
    assert.equal(validate(config), true, JSON.stringify(validate.errors));
    const outcome = parseAutomationConfig({ raw: config });
    assert.ok(outcome.ok);
    assert.deepEqual(outcome.config.execution.mcpServers[0]?.headers, headers);
  }
});

const AT = "execution.mcpServers[0].headers";
// `schema: false` marks a rule that compares two settings, which JSON Schema cannot state.
const REFUSED = [
  {
    name: "headers on a stdio server",
    server: { transport: "stdio", command: "run", headers: { A: "x" } },
    path: AT,
    message: /^Expected no headers on a stdio server, /u,
    schema: true,
  },
  ...["${OTHER}", "${API_TOKEN:-x}", "${API_TOKEN} ${HOME}", "${API_TOKEN", "${}"].map((value) => ({
    name: `the reference in ${value}`,
    server: { headers: { A: value } },
    path: `${AT}.A`,
    message: /^Expected each \$\{NAME\} to name a secret that envSecretRefs lists, /u,
    schema: false,
  })),
  ...["", "a b", "A:", "A\n", "é"].map((header) => ({
    name: `the header name ${JSON.stringify(header)}`,
    server: { headers: { [header]: "x" } },
    path: AT,
    message: /^Expected a header name, /u,
    schema: true,
  })),
  ...["a\nb", "a\rb", "a\r\nB: c", "a\n"].map((value) => ({
    name: `the value ${JSON.stringify(value)}`,
    server: { headers: { A: value } },
    path: `${AT}.A`,
    message: /^Expected text on one line, /u,
    schema: true,
  })),
];

for (const { name, server, path, message, schema } of REFUSED) {
  test(`refused: ${name}`, () => {
    const config = configWith(server);
    assert.equal(validate(config), !schema);
    const outcome = parseAutomationConfig({ raw: config });
    assert.ok(!outcome.ok);
    assert.deepEqual(
      outcome.rejections.map((rejection) => rejection.path),
      [path],
    );
    assert.match(outcome.rejections[0]?.message ?? "", message);
    assert.match(outcome.rejections[0]?.message ?? "", /\. Fix: .+\. Not a fix: ./u);
  });
}
