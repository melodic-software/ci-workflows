import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { exportOtlpPayload } from "./otlp-exporter.ts";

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
  assert.deepEqual(connectLines, ["CONNECT collector.example.com:443 HTTP/1.1"]);
});

test("exportOtlpPayload rejects when the server switches protocols", async () => {
  const server = await listenOnLoopback();
  server.server.on("connection", (socket) => {
    socket.once("data", () => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n");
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
    for (const endpoint of [`http://127.0.0.1:${port}/`, `https://93.184.216.34:${port}/`]) {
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
  const server = await listenOnLoopback((_req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
    res.end();
  });
  try {
    await assert.rejects(
      exportOtlpPayload({
        endpoint: `http://127.0.0.1:${server.port}/v1/traces`,
        payload: { hello: "redirect" },
        allowInsecureLocalHttp: true,
      }),
      { code: "OTLP_EXPORT_FAILED", message: "OTLP endpoint answered with a redirect" },
    );
  } finally {
    await server.close();
  }
});
