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

test("an agent can write to its copy of the Python and packages of uv, and the prepared ones stay as they are", async (t) => {
  await withTempRoot("uv-downloads-", async (root) => {
    const tools = path.join(root, "check-tools");
    const pythons = path.join(tools, "share/uv/python");
    const version = path.join(pythons, "cpython-3.1.4");
    const cache = path.join(tools, "home/.cache/uv/wheels");
    for (const folder of [version, cache]) {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "file"), "prepared");
    }
    fs.symlinkSync(version, path.join(pythons, "cpython-3.1"));
    const saved = process.env.AUTOMATION_CHECK_TOOLS_DIR;
    t.after(() => {
      if (saved === undefined) delete process.env.AUTOMATION_CHECK_TOOLS_DIR;
      else process.env.AUTOMATION_CHECK_TOOLS_DIR = saved;
    });
    process.env.AUTOMATION_CHECK_TOOLS_DIR = tools;

    const { homeDir, xdgDataHome } = createIsolatedHomeLayout(root);

    const copiedPythons = path.join(homeDir, ".local/share/uv/python");
    assert.deepEqual(fs.readdirSync(copiedPythons), ["cpython-3.1.4"]);
    assert.equal(
      fs.realpathSync(path.join(xdgDataHome, "uv/python")),
      fs.realpathSync(copiedPythons),
    );
    for (const [copy, prepared] of [
      [path.join(copiedPythons, "cpython-3.1.4"), version],
      [path.join(homeDir, ".cache/uv/wheels"), cache],
    ] as const) {
      assert.equal(fs.readFileSync(path.join(copy, "file"), "utf8"), "prepared");
      fs.writeFileSync(path.join(copy, "file"), "changed");
      assert.equal(fs.readFileSync(path.join(prepared, "file"), "utf8"), "prepared");
    }
  });
});

test("cleanup deletes the read-only folders that an agent left in its home", () => {
  const layout = createIsolatedHomeLayout();
  const module = path.join(layout.homeDir, "go/pkg/mod/example.test@v1.0.0");
  fs.mkdirSync(module, { recursive: true });
  fs.writeFileSync(path.join(module, "go.mod"), "module example.test\n", { mode: 0o444 });
  fs.chmodSync(module, 0o555);

  layout.cleanup();

  assert.equal(fs.existsSync(layout.rootDir), false);
});

test("cleanup leaves the target of a link alone", () => {
  const layout = createIsolatedHomeLayout();
  const outside = createIsolatedHomeLayout();
  fs.chmodSync(outside.homeDir, 0o555);
  fs.symlinkSync(outside.homeDir, path.join(layout.homeDir, "link"));

  layout.cleanup();

  assert.equal(fs.statSync(outside.homeDir).mode & 0o777, 0o555);
  outside.cleanup();
});

test("a folder that cannot be deleted is one warning, and the files of the run are gone", (t) => {
  const layout = createIsolatedHomeLayout();
  const settings = layout.writeFile("home/settings.json", "{}");
  const outside = createIsolatedHomeLayout();
  const kept = outside.writeFile("settings.json", "{}");
  layout.writeFile("moved/settings.json", "{}");
  fs.rmSync(path.join(layout.rootDir, "moved"), { recursive: true });
  fs.symlinkSync(outside.rootDir, path.join(layout.rootDir, "moved"));
  const forged = path.join(layout.homeDir, "a\n::error::forged");
  fs.mkdirSync(forged);
  const removeFile = fs.rmSync;
  const refused = t.mock.method(fs, "rmSync", (target: string, options: fs.RmOptions) => {
    if (options.recursive !== true) return removeFile(target, options);
    throw Object.assign(new Error(`EACCES: permission denied, rmdir '${forged}'`), {
      code: "EACCES",
    });
  });
  const written = t.mock.method(process.stderr, "write", () => true);

  assert.doesNotThrow(() => layout.cleanup());

  const lines = written.mock.calls.map((call) => String(call.arguments[0])).join("");
  written.mock.restore();
  assert.match(
    lines,
    /^::warning [^\n]*EACCES[^\n]* 1 files with settings[^\n]*credentials[^\n]*\n$/u,
  );
  assert.equal(fs.existsSync(settings), false);
  assert.equal(fs.existsSync(kept), true);
  refused.mock.restore();
  layout.cleanup();
  outside.cleanup();
  assert.equal(fs.existsSync(layout.rootDir), false);
});

test("a folder whose mode cannot be changed does not stop the deletion of the others", (t) => {
  const layout = createIsolatedHomeLayout();
  const change = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (target: string, mode: number) => {
    if (target === layout.homeDir) throw new Error("EPERM");
    change(target, mode);
  });

  layout.cleanup();

  assert.equal(fs.existsSync(layout.rootDir), false);
});
