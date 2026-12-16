import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  ALLOWED_HIL_LABELS,
  ALLOWED_HIL_WORKFLOWS,
  type HilExecFileImpl,
  type HilRouteOptions,
  handleHilDispatchPost,
  handleHilSignalPost,
  handleSessionGet,
} from "./hil-routes.ts";
import {
  assertLoopbackHost,
  generateBootCsrfToken,
  isExpectedLoopbackHost,
} from "./loopback-security.ts";
import { scrubSecrets } from "./secret-scrub.ts";
import { createSseEventHub } from "./sse-events.ts";

function startHilTestServer(hil?: HilRouteOptions) {
  const csrfToken = generateBootCsrfToken();
  const sseHub = createSseEventHub({ heartbeatIntervalMs: 0 });
  const server = http.createServer((req, res) => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : null;
    if (port === null || !isExpectedLoopbackHost(req.headers.host, port)) {
      res.writeHead(421, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Misdirected Request" }));
      return;
    }
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    const sendJson = (code: number, payload: Record<string, unknown>) => {
      res.writeHead(code, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(payload));
    };
    const ctx = { port, csrfToken, sseHub, hil, sendJson };
    if (req.method === "GET" && pathname === "/api/session") {
      handleSessionGet(req, ctx);
      return;
    }
    if (req.method === "POST" && pathname === "/api/hil/dispatch") {
      void handleHilDispatchPost(req, ctx);
      return;
    }
    if (req.method === "POST" && pathname === "/api/hil/signal") {
      void handleHilSignalPost(req, ctx);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise<{
    readonly url: string;
    readonly port: number;
    readonly sseHub: typeof sseHub;
    readonly close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind HIL test server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        sseHub,
        close: () =>
          new Promise<void>((done) => {
            sseHub.close();
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

test("loopback security supports 127.0.0.1 and ::1 exclusively and validates Host headers", () => {
  assert.doesNotThrow(() => assertLoopbackHost("127.0.0.1"));
  assert.doesNotThrow(() => assertLoopbackHost("::1"));
  for (const badHost of ["0.0.0.0", "::", "localhost", "10.0.0.1", ""]) {
    assert.throws(() => assertLoopbackHost(badHost), RangeError);
  }
  assert.equal(isExpectedLoopbackHost("127.0.0.1:8775", 8775), true);
  assert.equal(isExpectedLoopbackHost("localhost:8775", 8775), true);
  assert.equal(isExpectedLoopbackHost("[::1]:8775", 8775), true);
  assert.equal(isExpectedLoopbackHost("attacker.example:8775", 8775), false);
  assert.equal(isExpectedLoopbackHost("127.0.0.1:9999", 8775), false);
});

test("GET /api/session refuses cross-origin headers, sets no-store, and fails closed on empty repository allowlist", async () => {
  const srv = await startHilTestServer();
  try {
    const crossOrigin = await fetch(`${srv.url}/api/session`, {
      headers: { Origin: "http://evil.example" },
    });
    assert.equal(crossOrigin.status, 403);

    const crossSite = await fetch(`${srv.url}/api/session`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    const ok = await fetch(`${srv.url}/api/session`, {
      headers: { Origin: srv.url, "Sec-Fetch-Site": "same-origin" },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const session = await ok.json();
    assert.equal(session.schemaVersion, 1);
    assert.equal(typeof session.csrfToken, "string");
    assert.deepEqual(session.capabilities, { dispatch: false, signal: false });

    const failClosed = await fetch(`${srv.url}/api/hil/dispatch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-console-token": session.csrfToken,
      },
      body: JSON.stringify({
        repository: "acme/web",
        workflow: "explore.yml",
        ref: "main",
      }),
    });
    assert.equal(failClosed.status, 403);
  } finally {
    await srv.close();
  }
});

test("POST /api/hil/dispatch enforces CSRF/Origin/Host/allowlists, calls execFile without shell, and emits SSE event", async () => {
  const calls: Array<{
    file: string;
    args: readonly string[];
    shell: boolean;
  }> = [];
  const execFileImpl: HilExecFileImpl = async (file, args, opts) => {
    calls.push({ file, args, shell: opts.shell });
    return { stdout: "", stderr: "" };
  };

  const srv = await startHilTestServer({
    allowedRepositories: ["acme/web"],
    execFileImpl,
    nowIso: () => "2026-12-16T02:00:00Z",
  });
  try {
    const session = await (await fetch(`${srv.url}/api/session`)).json();
    const token = session.csrfToken;
    assert.deepEqual(session.capabilities, { dispatch: true, signal: true });

    const post = (headers: Record<string, string>, body: unknown) =>
      fetch(`${srv.url}/api/hil/dispatch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-console-token": token,
          ...headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    const noToken = await fetch(`${srv.url}/api/hil/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repository: "acme/web", workflow: "explore.yml" }),
    });
    assert.equal(noToken.status, 403);
    assert.equal((await post({ "x-console-token": "wrong" }, {})).status, 403);
    assert.equal(
      (
        await post(
          { origin: "http://attacker.example" },
          { repository: "acme/web", workflow: "explore.yml" },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await post(
          { "sec-fetch-site": "cross-site" },
          { repository: "acme/web", workflow: "explore.yml" },
        )
      ).status,
      403,
    );

    assert.equal((await post({}, { pad: "x".repeat(9000) })).status, 413);

    assert.equal(
      (await post({}, { repository: "other/repo", workflow: "explore.yml" }))
        .status,
      403,
    );
    assert.equal(
      (await post({}, { repository: "../evil", workflow: "explore.yml" }))
        .status,
      400,
    );

    assert.equal(
      (await post({}, { repository: "acme/web", workflow: "arbitrary.yml" }))
        .status,
      400,
    );
    assert.equal(
      (
        await post(
          {},
          {
            repository: "acme/web",
            workflow: "explore.yml",
            ref: "--upload-pack=sh",
          },
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await post(
          {},
          {
            repository: "acme/web",
            workflow: "explore.yml",
            inputs: { "plugin-dirs": "/evil" },
          },
        )
      ).status,
      400,
    );
    assert.equal(calls.length, 0);

    const rebindStatus = await new Promise<number | undefined>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: srv.port,
            path: "/api/hil/dispatch",
            method: "POST",
            headers: {
              Host: `evil.example:${srv.port}`,
              "content-type": "application/json",
              "x-console-token": token,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on("error", reject);
        req.end("{}");
      },
    );
    assert.equal(rebindStatus, 421);

    assert.ok(ALLOWED_HIL_WORKFLOWS.includes("implement-work-item.yml"));
    const okRes = await post(
      { origin: srv.url, "sec-fetch-site": "same-origin" },
      {
        repository: "acme/web",
        workflow: "implement-work-item.yml",
        ref: "main",
        inputs: { "issue-number": 42, scope: "packages/automation-console" },
      },
    );
    assert.equal(okRes.status, 202);
    const okJson = await okRes.json();
    assert.equal(okJson.dispatched, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.file, "gh");
    assert.equal(calls[0]?.shell, false);
    assert.deepEqual(calls[0]?.args, [
      "workflow",
      "run",
      "implement-work-item.yml",
      "--repo",
      "acme/web",
      "--ref",
      "main",
      "-f",
      "issue-number=42",
      "-f",
      "scope=packages/automation-console",
    ]);

    const buffered = srv.sseHub.getBufferedEvents();
    assert.equal(buffered.length, 1);
    assert.equal(buffered[0]?.eventName, "stage.queued");
    assert.equal(buffered[0]?.data.stage, "work");
    assert.equal(buffered[0]?.data.repository, "acme/web");
  } finally {
    await srv.close();
  }
});

test("POST /api/hil/signal validates target/action/label allowlist, invokes gh safely, and emits signal SSE events", async () => {
  const calls: Array<{
    file: string;
    args: readonly string[];
    shell: boolean;
  }> = [];
  const execFileImpl: HilExecFileImpl = async (file, args, opts) => {
    if (args.includes("needs-human")) {
      throw new Error("gh failed with Bearer ghp_leakToken12345");
    }
    calls.push({ file, args, shell: opts.shell });
    return scrubSecrets({ stdout: "", stderr: "" });
  };

  const srv = await startHilTestServer({
    allowedRepositories: ["acme/web"],
    execFileImpl,
  });
  try {
    const session = await (await fetch(`${srv.url}/api/session`)).json();
    const postSignal = (body: unknown, token = session.csrfToken) =>
      fetch(`${srv.url}/api/hil/signal`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-console-token": token,
          origin: srv.url,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify(body),
      });

    assert.equal(
      (
        await postSignal({
          repository: "acme/web",
          targetKind: "commit",
          targetNumber: 1,
          action: "add-label",
          label: "agent-ready",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await postSignal({
          repository: "acme/web",
          targetKind: "issue",
          targetNumber: 0,
          action: "add-label",
          label: "agent-ready",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await postSignal({
          repository: "acme/web",
          targetKind: "issue",
          targetNumber: 12,
          action: "delete-branch",
          label: "agent-ready",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await postSignal({
          repository: "acme/web",
          targetKind: "issue",
          targetNumber: 12,
          action: "add-label",
          label: "arbitrary-label",
        })
      ).status,
      400,
    );

    assert.ok(ALLOWED_HIL_LABELS.includes("do-not-merge"));
    const applyRes = await postSignal({
      repository: "acme/web",
      targetKind: "pull_request",
      targetNumber: 88,
      action: "add-label",
      label: "do-not-merge",
    });
    assert.equal(applyRes.status, 200);
    assert.deepEqual(calls[0], {
      file: "gh",
      args: [
        "pr",
        "edit",
        "88",
        "--repo",
        "acme/web",
        "--add-label",
        "do-not-merge",
      ],
      shell: false,
    });

    const removeRes = await postSignal({
      repository: "acme/web",
      targetKind: "issue",
      targetNumber: 19,
      action: "remove-label",
      label: "agent-ready",
    });
    assert.equal(removeRes.status, 200);
    assert.deepEqual(calls[1], {
      file: "gh",
      args: [
        "issue",
        "edit",
        "19",
        "--repo",
        "acme/web",
        "--remove-label",
        "agent-ready",
      ],
      shell: false,
    });

    const errRes = await postSignal({
      repository: "acme/web",
      targetKind: "issue",
      targetNumber: 19,
      action: "add-label",
      label: "needs-human",
    });
    assert.equal(errRes.status, 502);
    const errText = await errRes.text();
    assert.equal(errText.includes("ghp_leakToken12345"), false);
    assert.match(errText, /\[REDACTED\]/u);

    const events = srv.sseHub.getBufferedEvents();
    assert.equal(events.length, 2);
    assert.equal(events[0]?.eventName, "signal.applied");
    assert.equal(events[1]?.eventName, "signal.removed");
  } finally {
    await srv.close();
  }
});
