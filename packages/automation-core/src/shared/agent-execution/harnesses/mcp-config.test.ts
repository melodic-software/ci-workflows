import assert from "node:assert/strict";
import { test } from "node:test";

import { selectMcpServersForStage } from "./mcp-config.ts";

test("a stage gets the servers that allow it, with their secrets", () => {
  const selected = selectMcpServersForStage({
    servers: [
      { name: "local", transport: "stdio", command: "run", args: ["--fast"] },
      { name: "empty", transport: "stdio", command: "run", allowedStages: [] },
      { name: "other", transport: "stdio", command: "run", allowedStages: ["review"] },
      {
        name: "remote",
        transport: "http",
        url: "https://mcp.example.com/",
        envSecretRefs: ["TOKEN"],
        allowedStages: ["implement"],
      },
    ],
    stage: "implement",
    mcpSecrets: { TOKEN: "value", UNUSED: "x" },
  });
  assert.deepEqual(selected, [
    { name: "local", transport: "stdio", command: "run", args: ["--fast"], env: {} },
    { name: "empty", transport: "stdio", command: "run", env: {} },
    { name: "remote", transport: "http", url: "https://mcp.example.com/", env: { TOKEN: "value" } },
  ]);
  assert.ok([selected, ...selected, selected[0]?.args].every(Object.isFrozen));
  assert.deepEqual(selectMcpServersForStage({ servers: undefined, stage: "implement" }), []);
});

test("a remote server with a blocked address is refused, and a missing secret too", () => {
  for (const transport of ["http", "sse"] as const) {
    const servers = [{ name: "metadata", transport, url: "http://169.254.169.254/" }];
    assert.throws(() => selectMcpServersForStage({ servers, stage: "implement" }), {
      code: "OTLP_ENDPOINT_SSRF_BLOCKED",
    });
    const skipped = [{ ...servers[0], transport, name: "x", allowedStages: ["review"] }];
    assert.deepEqual(selectMcpServersForStage({ servers: skipped, stage: "implement" }), []);
  }
  const servers = [{ name: "s", transport: "stdio" as const, envSecretRefs: ["TOKEN"] }];
  assert.throws(() => selectMcpServersForStage({ servers, stage: "implement" }), /TOKEN/);
});

test("a hosted server gets its headers with the secrets filled in", () => {
  for (const transport of ["http", "sse"] as const) {
    const servers = [
      {
        name: "remote",
        transport,
        url: "https://mcp.example.com/",
        envSecretRefs: ["USER_ID", "TOKEN"],
        headers: {
          Authorization: `Bearer \${TOKEN}`,
          "X-Pair": `\${USER_ID}:\${TOKEN}`,
          "X-A": "$1",
        },
      },
    ];
    const [entry] = selectMcpServersForStage({
      servers,
      stage: "implement",
      mcpSecrets: { USER_ID: "me", TOKEN: `a$&\${USER_ID}` },
    });
    assert.deepEqual(entry?.headers, {
      Authorization: `Bearer a$&\${USER_ID}`,
      "X-Pair": `me:a$&\${USER_ID}`,
      "X-A": "$1",
    });
  }
});

test("a header that names a missing or undeclared secret fails", () => {
  const server = { name: "s", transport: "http" as const, url: "https://mcp.example.com/" };
  for (const [envSecretRefs, mcpSecrets] of [
    [["TOKEN"], {}],
    [["TOKEN"], { TOKEN: "" }],
    [[], { TOKEN: "value" }],
  ] as const) {
    const servers = [{ ...server, envSecretRefs, headers: { Authorization: `\${TOKEN}` } }];
    assert.throws(() => selectMcpServersForStage({ servers, stage: "implement", mcpSecrets }), {
      code: "MCP_SECRET_MISSING",
    });
  }
});

test("a secret that cannot stand in a header as stored fails, and the error does not show it", () => {
  for (const secret of ["pasted-key\n", "pasted-key\r\n", " pasted-key", "pasted\nkey"]) {
    const servers = [
      {
        name: "s",
        transport: "http" as const,
        url: "https://mcp.example.com/",
        envSecretRefs: ["TOKEN"],
        headers: { Authorization: `Bearer \${TOKEN}` },
      },
    ];
    assert.throws(
      () =>
        selectMcpServersForStage({ servers, stage: "implement", mcpSecrets: { TOKEN: secret } }),
      (error: Error & { code?: string }) =>
        error.code === "MCP_SECRET_MALFORMED" && !error.message.includes("pasted"),
    );
  }
});
