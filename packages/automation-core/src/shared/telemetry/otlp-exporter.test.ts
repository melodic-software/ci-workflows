import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  exportOtlpPayload,
  OtlpEndpointError,
  resolveAndValidateOtlpEndpoint,
  validateOtlpEndpoint,
} from "./otlp-exporter.ts";

test("validateOtlpEndpoint blocks trailing-dot metadata hosts, IPv4-mapped IPv6, CGNAT, 0.0.0.0/8, and loopback ranges", () => {
  const blockedUrls = [
    "https://metadata.google.internal./computeMetadata/v1/",
    "https://metadata.google.internal../computeMetadata/v1/",
    "https://metadata.goog./computeMetadata/v1/",
    "https://[::ffff:169.254.169.254]/v1/traces",
    "https://[::ffff:127.0.0.1]/v1/traces",
    "https://[::ffff:10.0.0.1]/v1/traces",
    "https://[::ffff:a9fe:a9fe]/v1/traces",
    "https://[64:ff9b::169.254.169.254]/v1/traces",
    "https://[::]/v1/traces",
    "https://[::1]/v1/traces",
    "https://[fe80::1]/v1/traces",
    "https://[febf::1]/v1/traces",
    "https://[fc00::1]/v1/traces",
    "https://[fd00:ec2::254]/v1/traces",
    "https://0.0.0.0/v1/traces",
    "https://0.1.2.3/v1/traces",
    "https://100.64.0.1/v1/traces",
    "https://100.127.255.254/v1/traces",
    "https://127.0.0.1/v1/traces",
    "https://127.0.0.2/v1/traces",
    "https://127.255.255.254/v1/traces",
    "https://localhost/v1/traces",
    "https://localhost./v1/traces",
    "https://sub.localhost/v1/traces",
    "https://169.254.169.254/latest/meta-data",
    "https://172.16.0.1/v1/traces",
    "https://192.168.1.1/v1/traces",
  ];

  for (const url of blockedUrls) {
    assert.throws(
      () => validateOtlpEndpoint(url),
      (error: unknown) =>
        error instanceof OtlpEndpointError &&
        error.code === "OTLP_ENDPOINT_SSRF_BLOCKED",
      `expected SSRF block for ${url}`,
    );
  }

  for (const url of [
    "http://127.0.0.2:4318/v1/traces",
    "http://0.0.0.0:4318/v1/traces",
    "http://[::ffff:127.0.0.1]:4318/v1/traces",
    "http://100.64.0.1:4318/v1/traces",
  ]) {
    assert.throws(
      () => validateOtlpEndpoint(url, { allowInsecureLocalHttp: true }),
      (error: unknown) =>
        error instanceof OtlpEndpointError &&
        error.code === "OTLP_ENDPOINT_SSRF_BLOCKED",
      `expected SSRF block even with allowInsecureLocalHttp for ${url}`,
    );
  }

  assert.equal(
    validateOtlpEndpoint("https://collector.example.com/v1/traces").hostname,
    "collector.example.com",
  );
  assert.equal(
    validateOtlpEndpoint("http://127.0.0.1:4318/v1/traces", {
      allowInsecureLocalHttp: true,
    }).hostname,
    "127.0.0.1",
  );
  assert.equal(
    validateOtlpEndpoint("http://localhost.:4318/v1/traces", {
      allowInsecureLocalHttp: true,
    }).hostname,
    "localhost.",
  );
});

test("exportOtlpPayload resolves DNS, blocks private/metadata resolved IPs, and enforces redirect: error", async () => {
  const blockedResolvedIps = [
    "169.254.169.254",
    "127.0.0.1",
    "127.0.0.2",
    "0.0.0.0",
    "100.64.0.10",
    "10.0.0.5",
    "172.16.1.1",
    "192.168.1.1",
    "::ffff:169.254.169.254",
    "::ffff:127.0.0.1",
    "::1",
    "fe80::1",
    "fd00:ec2::254",
  ];

  for (const address of blockedResolvedIps) {
    let fetched = false;
    await assert.rejects(
      () =>
        exportOtlpPayload({
          endpoint: "https://rebind.example.com/v1/traces",
          payload: { ok: true },
          lookupFn: async () => [
            { address, family: address.includes(":") ? 6 : 4 },
          ],
          fetchFn: async () => {
            fetched = true;
            return { ok: true, status: 200 };
          },
        }),
      (error: unknown) =>
        error instanceof OtlpEndpointError &&
        error.code === "OTLP_ENDPOINT_SSRF_BLOCKED",
      `expected DNS SSRF block for ${address}`,
    );
    assert.equal(fetched, false, `fetch must not run for ${address}`);
  }

  let capturedRedirect: string | undefined;
  const result = await exportOtlpPayload({
    endpoint: "https://collector.example.com/v1/traces",
    payload: { ok: true },
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchFn: async (_url, init) => {
      capturedRedirect = init.redirect;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(capturedRedirect, "error");
});

async function resolveTo(address: string, host = "collector.example.com") {
  return resolveAndValidateOtlpEndpoint(`https://${host}/v1/traces`, {
    allowInsecureLocalHttp: true,
    lookupFn: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
  });
}

test("resolved addresses at the edges of each blocked range are rejected", async () => {
  for (const address of [
    "0.0.0.0",
    "0.255.255.255",
    "10.0.0.0",
    "10.255.255.255",
    "100.64.0.0",
    "100.127.255.255",
    "127.0.0.0",
    "127.255.255.255",
    "169.254.0.0",
    "169.254.255.255",
    "172.16.0.0",
    "172.31.255.255",
    "192.0.0.0",
    "192.0.0.255",
    "192.168.0.0",
    "192.168.255.255",
    "198.18.0.0",
    "198.19.255.255",
    "224.0.0.0",
    "255.255.255.255",
    "::",
    "::2",
    "::ffff:ffff",
    "::ffff:0:0",
    "::ffff:8.8.8.8",
    "64:ff9b::",
    "64:ff9b:1:ffff:ffff:ffff:ffff:ffff",
    "100::",
    "100::ffff:ffff:ffff:ffff",
    "fc00::",
    "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fe80::",
    "fe80::1%eth0",
    "FEBF:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "ff00::",
    "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "not-an-address",
  ]) {
    await assert.rejects(
      () => resolveTo(address),
      { code: "OTLP_ENDPOINT_SSRF_BLOCKED" },
      `expected a block for ${address}`,
    );
  }
});

test("resolved addresses just outside each blocked range are accepted", async () => {
  for (const address of [
    "1.0.0.0",
    "9.255.255.255",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.0",
    "169.253.255.255",
    "169.255.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "191.255.255.255",
    "192.0.1.0",
    "192.167.255.255",
    "192.169.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "::1:0:0",
    "::fffe:0:0",
    "::1:0:0:0",
    "64:ff9a:ffff:ffff:ffff:ffff:ffff:ffff",
    "64:ff9b:2::",
    "ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "100:0:0:1::",
    "fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fe00::",
    "fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fec0::",
    "feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "2606:4700::1%eth0",
  ]) {
    const url = await resolveTo(address);
    assert.equal(url.hostname, "collector.example.com", address);
  }
});

test("only the exact loopback addresses are accepted for an allowed localhost", async () => {
  for (const address of [
    "127.0.0.1",
    "::1",
    "::1%lo",
    "0:0:0:0:0:0:0:1",
    "::0.0.0.1",
  ]) {
    const url = await resolveTo(address, "localhost");
    assert.equal(url.hostname, "localhost", address);
    await assert.rejects(() => resolveTo(address), {
      code: "OTLP_ENDPOINT_SSRF_BLOCKED",
    });
  }
  for (const address of ["127.0.0.2", "::2", "::ffff:127.0.0.1"]) {
    await assert.rejects(() => resolveTo(address, "localhost"), {
      code: "OTLP_ENDPOINT_SSRF_BLOCKED",
    });
  }
});

async function listenOnLoopback(handler?: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected numeric loopback address");
  }
  return {
    server,
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("exportOtlpPayload connects to the checked address without a second lookup", async (t) => {
  const received: unknown[] = [];
  const server = await listenOnLoopback(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      method: req.method,
      url: req.url,
      host: req.headers.host,
      contentType: req.headers["content-type"],
      apiKey: req.headers["x-api-key"],
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    });
    res.writeHead(503).end("busy");
  });
  const secondLookup = t.mock.method(dns, "lookup", () => {
    throw new Error("the host was looked up again");
  });
  try {
    const result = await exportOtlpPayload({
      endpoint: `http://localhost:${server.port}/v1/traces?tenant=a`,
      payload: { text: "\u00e9 \u2713" },
      headers: { "x-api-key": "key-1" },
      allowInsecureLocalHttp: true,
      lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    assert.deepEqual(result, { ok: false, status: 503 });
    assert.deepEqual(received, [
      {
        method: "POST",
        url: "/v1/traces?tenant=a",
        host: `localhost:${server.port}`,
        contentType: "application/json",
        apiKey: "key-1",
        body: { text: "\u00e9 \u2713" },
      },
    ]);
    assert.equal(secondLookup.mock.callCount(), 0);
  } finally {
    await server.close();
  }
});

test("exportOtlpPayload applies timeoutMs to the DNS lookup", async () => {
  let fetched = false;
  await assert.rejects(
    exportOtlpPayload({
      endpoint: "https://collector.example.com/v1/traces",
      payload: {},
      timeoutMs: 20,
      lookupFn: async () => {
        await delay(500);
        return [{ address: "93.184.216.34", family: 4 }];
      },
      fetchFn: async () => {
        fetched = true;
        return { ok: true, status: 200 };
      },
    }),
    { code: "OTLP_ENDPOINT_SSRF_BLOCKED" },
  );
  assert.equal(fetched, false);
});

test("exportOtlpPayload applies timeoutMs to a server that never answers", async () => {
  const server = await listenOnLoopback(() => undefined);
  try {
    await assert.rejects(
      exportOtlpPayload({
        endpoint: `http://127.0.0.1:${server.port}/v1/traces`,
        payload: {},
        timeoutMs: 100,
        allowInsecureLocalHttp: true,
      }),
      { name: "TimeoutError" },
    );
  } finally {
    await server.close();
  }
});

test("exportOtlpPayload applies timeoutMs while a proxy tunnel is opening", {
  timeout: 10_000,
}, async (t) => {
  const sockets: net.Socket[] = [];
  const connectLines: string[] = [];
  const proxy = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    socket.once("data", (chunk) => {
      connectLines.push(chunk.toString("latin1").split("\r\n")[0] ?? "");
    });
  });
  await new Promise<void>((resolve) => {
    proxy.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = proxy.address() as net.AddressInfo;
  const defaultAgent = https.globalAgent;
  https.globalAgent = new https.Agent({
    proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${port}` },
  });
  t.after(async () => {
    https.globalAgent = defaultAgent;
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  });
  await assert.rejects(
    exportOtlpPayload({
      endpoint: "https://collector.example.com/v1/traces",
      payload: {},
      timeoutMs: 300,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    }),
    { name: "TimeoutError" },
  );
  assert.deepEqual(connectLines, [
    "CONNECT collector.example.com:443 HTTP/1.1",
  ]);
});

test("exportOtlpPayload rejects when the server switches protocols", async () => {
  const server = await listenOnLoopback();
  server.server.on("connection", (socket) => {
    socket.once("data", () => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n",
      );
    });
  });
  try {
    await assert.rejects(
      exportOtlpPayload({
        endpoint: `http://127.0.0.1:${server.port}/v1/traces`,
        payload: {},
        allowInsecureLocalHttp: true,
      }),
      { message: "OTLP export request closed without a response" },
    );
  } finally {
    await server.close();
  }
});

test("exportOtlpPayload normalizes caller headers like fetch", async () => {
  const received: http.IncomingHttpHeaders[] = [];
  const server = await listenOnLoopback((req, res) => {
    received.push(req.headers);
    res.end();
  });
  try {
    const result = await exportOtlpPayload({
      endpoint: `http://127.0.0.1:${server.port}/v1/traces`,
      payload: { text: "\u00e9" },
      headers: {
        authorization: "Bearer x\n",
        "x-tenant": "\u00e9",
        host: "other.example.com",
        "content-length": "99",
      },
      allowInsecureLocalHttp: true,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(received, [
      {
        authorization: "Bearer x",
        connection: "keep-alive",
        "content-length": "13",
        "content-type": "application/json",
        host: `127.0.0.1:${server.port}`,
        "user-agent": "node",
        "x-tenant": "\u00e9",
      },
    ]);
  } finally {
    await server.close();
  }
});

test("exportOtlpPayload refuses the ports fetch blocks before connecting", async (t) => {
  const connect = t.mock.method(net.Socket.prototype, "connect", () => {
    throw new Error("connected");
  });
  for (const port of [22, 25, 6000, 6667, 10080]) {
    for (const endpoint of [
      `http://127.0.0.1:${port}/`,
      `https://93.184.216.34:${port}/`,
    ]) {
      await assert.rejects(
        exportOtlpPayload({
          endpoint,
          payload: {},
          allowInsecureLocalHttp: true,
        }),
        { code: "OTLP_EXPORT_FAILED" },
        endpoint,
      );
    }
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("exportOtlpPayload rejects HTTP redirects on live loopback server", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected numeric loopback address");
    }
    await assert.rejects(() =>
      exportOtlpPayload({
        endpoint: `http://127.0.0.1:${address.port}/v1/traces`,
        payload: { hello: "redirect" },
        allowInsecureLocalHttp: true,
      }),
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});
