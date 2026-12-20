import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  exportOtlpPayload,
  OtlpEndpointError,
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
