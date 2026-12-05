import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";

import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import {
  assertLoopbackHost,
  escapeHtml,
  renderDashboardHtml,
  startDashboardServer,
} from "./index.mjs";

const SHA = "d".repeat(40);

test("web-ui enforces loopback 127.0.0.1 binding, strict CSP, read-only methods, and XSS escaping", async () => {
  assert.throws(() => assertLoopbackHost("0.0.0.0"), RangeError);
  assert.throws(() => assertLoopbackHost("::"), RangeError);

  assert.equal(
    escapeHtml("<script>alert(\"xss\")</script> & 'quote'"),
    "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;quote&#39;",
  );

  const status = computeFleetStatus([
    {
      owner: "org",
      repo: '<img src=x onerror="alert(1)">',
      observedAt: "2026-12-03T12:00:00Z",
      prs: [
        {
          number: 5,
          headSha: SHA,
          baseRef: "main",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          reviewDecision: "APPROVED",
          checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
          unresolvedThreads: [],
          hadPreviousPassingCi: false,
          ownerGatePending: false,
        },
      ],
    },
  ]);
  const bottlenecks = analyzeBottlenecks({
    observedAt: "2026-12-03T12:00:00Z",
  });
  const traces = queryTraces([], { observedAt: "2026-12-03T12:00:00Z" });

  const html = renderDashboardHtml({ status, bottlenecks, traces });
  assert.doesNotMatch(html, /<img src=x/u);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/u);

  const server = await startDashboardServer({
    getSnapshot: () => ({ status, bottlenecks, traces }),
  });
  try {
    assert.equal(server.host, "127.0.0.1");
    const res = await fetch(`${server.url}/`);
    assert.equal(res.status, 200);
    assert.match(
      res.headers.get("content-security-policy") ?? "",
      /default-src 'none'/u,
    );
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    const body = await res.text();
    assert.doesNotMatch(body, /<img src=x/u);
    assert.doesNotMatch(body, /<script\b/iu);
    assert.doesNotMatch(body, /\u2014/u);
    assert.match(body, /data-stage="intake"/u);
    assert.match(body, /data-stage="sweep"/u);
    assert.match(body, /data-kpi="rate-limit-headroom"/u);

    const api = await fetch(`${server.url}/api/status`);
    assert.equal(api.status, 200);
    const json = await api.json();
    assert.equal(json.schemaVersion, 1);

    const postRes = await fetch(`${server.url}/api/status`, { method: "POST" });
    assert.equal(postRes.status, 405);

    const parsedUrl = new URL(server.url);
    const rebindStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: Number(parsedUrl.port),
          path: "/api/status",
          method: "GET",
          headers: { Host: `attacker.example:${parsedUrl.port}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(rebindStatus, 421);
  } finally {
    await server.close();
  }
});
