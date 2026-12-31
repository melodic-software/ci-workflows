import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";

import { makeInvocation, withTempRoot } from "../pipeline.fixture.ts";
import { buildIsolatedDriverEnv, createIsolatedHomeLayout } from "./isolated-home.ts";

async function runNpxWithoutPackage(root: string, env: Readonly<Record<string, string>>) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const tarball = `http://${request.headers.host}/biome.tgz`;
    const version = { name: "biome", version: "1.0.0", bin: "x", dist: { tarball } };
    response.statusCode = request.url === "/biome" ? 200 : 404;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name: "biome",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": version },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const child = spawn("npx", ["biome", "check"], {
      cwd: root,
      env: {
        ...env,
        npm_config_registry: `http://127.0.0.1:${port}/`,
        npm_config_cache: fs.mkdtempSync(path.join(root, "npm-cache-")),
        npm_config_fetch_retries: "0",
        npm_config_update_notifier: "false",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    const status = await new Promise((resolve) => child.on("close", resolve));
    return { status, stderr, downloads: requests.filter((url) => url.endsWith(".tgz")) };
  } finally {
    server.close();
  }
}

test("npx names a command that is missing and downloads nothing", async () => {
  await withTempRoot("missing-command-", async (root) => {
    const layout = createIsolatedHomeLayout(root);
    const env = buildIsolatedDriverEnv({ layout, invocation: makeInvocation(root) });
    const stopped = await runNpxWithoutPackage(root, env);
    assert.notEqual(stopped.status, 0);
    assert.match(stopped.stderr, /biome/u);
    assert.deepEqual(stopped.downloads, []);

    const { npm_config_yes: _, ...withoutSetting } = env;
    const control = await runNpxWithoutPackage(root, withoutSetting);
    assert.deepEqual(control.downloads, ["/biome.tgz"]);
  });
});

test("the isolated home has the extensions of gh that the setup installed", async (t) => {
  await withTempRoot("gh-extensions-", async (root) => {
    const tools = path.join(root, "check-tools");
    const installed = path.join(tools, "share/gh/extensions/gh-actions-lock");
    fs.mkdirSync(installed, { recursive: true });
    const saved = process.env.AUTOMATION_CHECK_TOOLS_DIR;
    t.after(() => {
      if (saved === undefined) delete process.env.AUTOMATION_CHECK_TOOLS_DIR;
      else process.env.AUTOMATION_CHECK_TOOLS_DIR = saved;
    });
    process.env.AUTOMATION_CHECK_TOOLS_DIR = tools;
    const { homeDir, xdgDataHome } = createIsolatedHomeLayout(root);
    for (const dataHome of [xdgDataHome, path.join(homeDir, ".local/share")]) {
      assert.equal(
        fs.realpathSync(path.join(dataHome, "gh/extensions/gh-actions-lock")),
        fs.realpathSync(installed),
      );
    }
    delete process.env.AUTOMATION_CHECK_TOOLS_DIR;
    assert.equal(fs.existsSync(path.join(createIsolatedHomeLayout(root).xdgDataHome, "gh")), false);
  });
});
