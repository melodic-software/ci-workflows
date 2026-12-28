"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { after, before, test } = require("node:test");

const { REAL_NPM } = require("#scripts/program-wrappers.cjs");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const {
  assertRefused,
  findCommand,
  makeCheckout,
  makePrograms,
  runInstall,
  withBwrap,
  writeFiles,
} = require("./checkout-fixture.cjs");

const registry = { tarballs: new Map(), requests: [], npmPath: "" };

function publish(name, version, files = {}) {
  const source = writeFiles(makeTemporaryDirectory("registry-package-"), {
    "package/package.json": {
      name,
      version,
      scripts: { postinstall: "touch ran" },
    },
    "package/index.js": `module.exports = "${name} ${version}";\n`,
    ...files,
  });
  const tarball = execFileSync("tar", ["-czf", "-", "-C", source, "package"]);
  const url = `/${name}/-/${path.basename(name)}-${version}.tgz`;
  registry.tarballs.set(url, tarball);
  return {
    version,
    resolved: `https://registry.npmjs.org${url}`,
    integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
    hasInstallScript: true,
  };
}

const sample = publish("sample", "1.0.0");
const server = http.createServer(({ url, headers }, response) => {
  registry.requests.push(url);
  const file = registry.tarballs.get(url.replace(/^\/elsewhere/u, ""));
  if (file) return response.end(file);
  const name = decodeURIComponent(url.slice(1));
  const tarball = `http://${headers.host}/${name}/-/${path.basename(name)}-1.0.0.tgz`;
  return response.end(
    JSON.stringify({
      name,
      versions: { "1.0.0": { name, version: "1.0.0", dist: { tarball } } },
    }),
  );
});

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const npm = `
[ "$1" != config ] || exec ${REAL_NPM} "$@"
case " $* " in
*" --registry=https://registry.npmjs.org/ "*)
  set -- "$@" --registry=http://127.0.0.1:${server.address().port}/ ;;
esac
${REAL_NPM} "$@" --fetch-retry-mintimeout=1 --fetch-retry-maxtimeout=1 || exit
env >node_modules/environment
`;
  registry.npmPath = makePrograms({ npm }).PATH;
});
after(() => server.close());

const elsewhere = () => `http://127.0.0.1:${server.address().port}/elsewhere/`;

const manifest = {
  name: "fixture",
  version: "1.0.0",
  dependencies: { sample: "1.0.0" },
};
const lockOf = (root, packages) => ({
  name: root.name,
  version: root.version,
  lockfileVersion: 3,
  requires: true,
  packages: { "": root, ...packages },
});
const lock = lockOf(manifest, { "node_modules/sample": sample });
const good = {
  ".gitignore": "node_modules/\n",
  "package.json": manifest,
  "package-lock.json": lock,
};

const workspaceRoot = { ...manifest, workspaces: ["member"] };
const lockWithMember = (version, locked) =>
  lockOf(workspaceRoot, {
    member: { version: "1.0.0", dependencies: { sample: version } },
    "member/node_modules/sample": locked,
    "node_modules/member": { resolved: "member", link: true },
    "node_modules/sample": sample,
  });
const member = {
  name: "member",
  version: "1.0.0",
  dependencies: { sample: "2.0.0" },
};
const workspace = {
  ...good,
  "package.json": workspaceRoot,
  "package-lock.json": lockWithMember("2.0.0", publish("sample", "2.0.0")),
};

async function install(made, npmPath = registry.npmPath) {
  registry.requests = [];
  const run = await runInstall(made, "npm.sh", { PATH: npmPath });
  assert.deepEqual(fs.readdirSync(run.temp), [], "the temporary folder is empty again");
  const strayRequests = registry.requests.filter((url) => url.startsWith("/elsewhere/"));
  assert.deepEqual(strayRequests, [], "only the public registry is asked");
  return run;
}

function assertNothingInstalled(run, reason) {
  assertRefused(run, reason);
  assert.equal(run.has("node_modules"), false);
}

test("the locked packages are installed without running a script", withBwrap, async () => {
  const run = await install(
    makeCheckout({
      ...good,
      ".npmrc":
        "ignore-scripts=false\nregistry=http://127.0.0.1:9/\ndry-run=true\ncache=.npm-cache\n",
      "npm-shrinkwrap.json": lockOf(manifest, {}),
      "package.json": {
        ...manifest,
        scripts: { postinstall: "touch root-ran" },
      },
    }),
  );
  assert.equal(run.code, 0, run.output);
  assert.match(run.read("node_modules/sample/index.js"), /sample 1\.0\.0/u);
  assert.equal(run.has("node_modules/sample/ran"), false);
  assert.equal(run.has("root-ran"), false);
  assert.equal(run.problems, "");
  assert.equal(run.changed, "");
  const environment = run.read("node_modules/environment");
  assert.match(environment, /^HOME=.*\/temp\/locked-packages\./mu);
  assert.doesNotMatch(environment, /planted-token|RUNNER_TEMP/u);
});

test("a lock file that does not match package.json stops the install", withBwrap, async () => {
  const dependencies = { ...manifest.dependencies, forgotten: "1.0.0" };
  const run = await install(
    makeCheckout({ ...good, "package.json": { ...manifest, dependencies } }),
  );
  assertNothingInstalled(run, /EUSAGE.*Missing: forgotten@1\.0\.0 from lock file/u);
});

test("a package that does not match its hash is not left behind", withBwrap, async () => {
  const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  const wrong = lockOf(manifest, {
    "node_modules/sample": { ...sample, integrity },
  });
  const run = await install(makeCheckout({ ...good, "package-lock.json": wrong }));
  assertNothingInstalled(run, /EINTEGRITY/u);
});

test("an install that would end up in the patch is undone", withBwrap, async () => {
  const run = await install(makeCheckout({ ...good, ".gitignore": "" }));
  assertNothingInstalled(run, /Add node_modules\/ to \.gitignore/u);
});

test("no request goes to another registry that the checkout names", withBwrap, async () => {
  const scoped = {
    ...manifest,
    dependencies: { ...manifest.dependencies, "@other/x": "1.0.0" },
  };
  const locked = publish("@other/x", "1.0.0");
  const resolved = `${elsewhere()}@other/x/-/x-1.0.0.tgz`;
  for (const [packages, reason] of [
    [{ "node_modules/@other/x": { ...locked, resolved } }, /not a public npm registry tarball/u],
    [{}, /EUSAGE.*Missing: @other\/x@1\.0\.0 from lock file/u],
  ]) {
    const run = await install(
      makeCheckout({
        ...good,
        ".npmrc": `@other:registry=${elsewhere()}\n`,
        "package.json": scoped,
        "package-lock.json": lockOf(scoped, {
          "node_modules/sample": sample,
          ...packages,
        }),
      }),
    );
    assertNothingInstalled(run, reason);
  }
});

test("a package.json that asks for more than registry versions is refused", withBwrap, async () => {
  const overrides = { sample: `${elsewhere()}sample/-/sample-1.0.0.tgz` };
  for (const [files, reason] of [
    [
      { ...good, "package.json": { ...manifest, overrides } },
      /overrides\.sample is not a registry/u,
    ],
    [{ "package-lock.json": lock }, /package\.json is not there/u],
  ]) {
    assertNothingInstalled(await install(makeCheckout(files)), reason);
  }
});

test("a .npmrc that is a link is not read either", withBwrap, async () => {
  const made = makeCheckout({ ...good, "config/npmrc": "dry-run=true\n" });
  fs.symlinkSync("config/npmrc", path.join(made.checkout, ".npmrc"));
  made.commit();
  const run = await install(made);
  assert.equal(run.code, 0, run.output);
  assert.equal(run.has("node_modules/sample/index.js"), true);
});

test("a workspace that asks for more than a registry version is refused", withBwrap, async () => {
  for (const [spec, reason] of [
    [`${elsewhere()}sample/-/sample-1.0.0.tgz`, /EALLOWREMOTE/u],
    ["git+https://packages.example.invalid/sample.git", /EALLOWGIT/u],
    ["file:../sample.tgz", /EALLOWFILE/u],
    ["file:../sample", /EALLOWDIRECTORY/u],
  ]) {
    const files = {
      ...workspace,
      "member/package.json": { ...member, dependencies: { sample: spec } },
      "sample.tgz": "",
      "sample/package.json": { name: "sample", version: "2.0.0" },
    };
    assertNothingInstalled(await install(makeCheckout(files)), reason);
  }
});

for (const [place, to] of [
  ["out of the checkout", "../outside"],
  ["into shared memory", `/dev/shm/agent-packages-${process.pid}`],
  ["into .git", ".git/member"],
  ["into the agent's context", ".automation-context/member"],
]) {
  test(`a workspace folder that links ${place} changes nothing there`, withBwrap, async (t) => {
    const made = makeCheckout(workspace);
    const linked = path.resolve(made.checkout, to);
    t.after(() => fs.rmSync(linked, { recursive: true, force: true }));
    writeFiles(linked, {
      "package.json": member,
      "node_modules/kept/index.js": "kept\n",
    });
    fs.symlinkSync(to, path.join(made.checkout, "member"));
    made.commit();
    const run = await install(made);
    assertNothingInstalled(run, /EROFS/u);
    assert.deepEqual(fs.readdirSync(path.join(linked, "node_modules")), ["kept"]);
  });
}

for (const [to, file] of [
  [".automation-context", "context.json"],
  ["src", "a.js"],
]) {
  test(`a node_modules folder that links to ${to} does not empty it`, withBwrap, async () => {
    const made = makeCheckout({
      ...workspace,
      "member/package.json": member,
      "src/a.js": "a\n",
    });
    fs.symlinkSync(`../${to}`, path.join(made.checkout, "member/node_modules"));
    made.commit();
    const run = await install(made);
    assert.equal(run.has(`${to}/${file}`), true);
    assertNothingInstalled(run, /links in node_modules folders: member\/node_modules/u);
  });
}

test("a failed install brings back the files that npm deletes", withBwrap, async () => {
  const run = await install(
    makeCheckout({
      ...workspace,
      "member/package.json": member,
      "member/node_modules/kept/index.js": "kept\n",
    }),
  );
  assert.equal(run.read("member/node_modules/kept/index.js"), "kept\n");
  assertNothingInstalled(run, /git tracks or does not ignore/u);
});

for (const [difference, content, mode] of [
  ["without the execute bit", "#!/usr/bin/env node\n", 0o644],
  ["with CRLF line ends", "#!/usr/bin/env node\r\n", 0o755],
]) {
  test(`a workspace's bin file ${difference} is named and restored`, withBwrap, async () => {
    const bin = { tool: "cli.js" };
    const locked = structuredClone(workspace["package-lock.json"]);
    locked.packages.member.bin = bin;
    const made = makeCheckout({
      ...workspace,
      "package-lock.json": locked,
      "member/package.json": { ...member, bin },
      "member/cli.js": content,
    });
    const file = path.join(made.checkout, "member/cli.js");
    fs.chmodSync(file, mode);
    made.commit();
    const run = await install(made);
    assertNothingInstalled(run, /executable and with LF line ends.* Changed: M member\/cli\.js/u);
    assert.equal(run.read("member/cli.js"), content);
    assert.equal(fs.statSync(file).mode & 0o111, mode & 0o111);
  });
}

const outerManifest = {
  name: "outer",
  version: "1.0.0",
  dependencies: { inner: "1.0.0" },
  bundleDependencies: ["inner"],
};
const publishOuter = (files) =>
  publish("outer", "1.0.0", {
    "package/package.json": outerManifest,
    ...files,
  });
const installOuter = (outer, inside) => {
  const root = { ...manifest, dependencies: { outer: "1.0.0" } };
  const packages = { "node_modules/outer": outer };
  for (const [name, entry] of Object.entries(inside)) {
    packages[`node_modules/outer/node_modules/${name}`] = entry;
  }
  return install(
    makeCheckout({
      ...good,
      "package.json": root,
      "package-lock.json": lockOf(root, packages),
    }),
  );
};
const installWithInner = (outer, inner) => {
  const { dependencies, bundleDependencies } = outerManifest;
  return installOuter({ ...outer, dependencies, bundleDependencies }, { inner });
};

test("a bundled package comes with the package around it", withBwrap, async () => {
  const outer = publishOuter({
    "package/node_modules/inner/package.json": {
      name: "inner",
      version: "1.0.0",
    },
    "package/node_modules/inner/index.js": "from the bundle\n",
  });
  const run = await installWithInner(outer, {
    version: "1.0.0",
    inBundle: true,
  });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.read("node_modules/outer/node_modules/inner/index.js"), "from the bundle\n");
  assert.deepEqual(registry.requests, ["/outer/-/outer-1.0.0.tgz"]);
});

test("npm asks for nothing when a bundled package is missing", withBwrap, async () => {
  publish("inner", "1.0.0");
  const run = await installWithInner(publishOuter({}), {
    version: "1.0.0",
    inBundle: true,
  });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.has("node_modules/outer/node_modules/inner"), false);
  assert.deepEqual(registry.requests, ["/outer/-/outer-1.0.0.tgz"]);
});

test(
  "a package without an address and a hash is refused unless it is bundled",
  withBwrap,
  async () => {
    for (const inner of [
      { version: "1.0.0" },
      {
        version: "1.0.0",
        inBundle: true,
        resolved: `${elsewhere()}inner/-/inner-1.0.0.tgz`,
      },
    ]) {
      assertNothingInstalled(
        await installWithInner(publishOuter({}), inner),
        /outer\/node_modules\/inner is not a public/u,
      );
    }
  },
);

test("a package that npm would download without a hash is refused", withBwrap, async () => {
  const dependencies = { inner: "1.0.0" };
  const inner = { version: "1.0.0", inBundle: true };
  const mid = { ...publish("mid", "1.0.0"), dependencies };
  publish("inner", "1.0.0");
  const bundlesMid = publishOuter({
    "package/node_modules/mid/package.json": {
      name: "mid",
      version: "1.0.0",
    },
  });
  for (const [outer, inside] of [
    [
      { ...publishOuter({}), dependencies: { mid: "1.0.0" } },
      { mid, inner },
    ],
    [
      { ...publishOuter({}), dependencies: { mid: "1.0.0" } },
      { mid, inner: { ...inner, name: "sample" } },
    ],
    [{ ...publishOuter({}), dependencies }, { inner }],
    [
      {
        ...bundlesMid,
        dependencies: { mid: "1.0.0" },
        bundleDependencies: ["mid"],
      },
      { mid: { ...inner, dependencies }, inner },
    ],
  ]) {
    assertNothingInstalled(
      await installOuter(outer, inside),
      /outer\/node_modules\/inner has no address and no hash.* do without the package/u,
    );
    assert.deepEqual(registry.requests, []);
  }
});

function publishWithGitFolder(version) {
  const marker = path.join(makeTemporaryDirectory("planted-"), "ran");
  const locked = publish("sample", version, {
    "package/.git/HEAD": "ref: refs/heads/main\n",
    "package/.git/config": `[core]\n\tfsmonitor = "touch '${marker}'; false"\n`,
    "package/.git/objects/info/.keep": "",
    "package/.git/refs/heads/.keep": "",
  });
  return { locked, ran: () => fs.existsSync(marker) };
}

test("git runs nothing from a package that the branch tracks as a gitlink", withBwrap, async () => {
  const { locked, ran } = publishWithGitFolder("3.0.0");
  const made = makeCheckout({
    ...workspace,
    "package-lock.json": lockWithMember("3.0.0", locked),
    "member/package.json": { ...member, dependencies: { sample: "3.0.0" } },
  });
  const gitlink = "member/node_modules/sample";
  made.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${gitlink}`);
  made.git("commit", "--quiet", "--no-verify", "--message=gitlink");
  fs.mkdirSync(path.join(made.checkout, gitlink), { recursive: true });
  const run = await install(made);
  assert.equal(ran(), false);
  assertNothingInstalled(run, /own \.git.*member\/node_modules\/sample\/\.git/u);
});

test(
  "a package that carries its own .git is refused, and the .git is gone",
  withBwrap,
  async () => {
    const { locked } = publishWithGitFolder("4.0.0");
    const root = { ...manifest, dependencies: { sample: "4.0.0" } };
    const made = makeCheckout({
      ...good,
      "package.json": root,
      "package-lock.json": lockOf(root, { "node_modules/sample": locked }),
    });
    assertNothingInstalled(await install(made), /own \.git.*node_modules\/sample\/\.git/u);
  },
);

test("an npm that does not know a setting of the install is not used", withBwrap, async () => {
  for (const command of [
    `${REAL_NPM} "$@" | sed 's/^allow-remote=.*/allow-remote=undefined/'`,
    "exit 1",
  ]) {
    const { PATH } = makePrograms({
      npm: `if [ "$1" = config ]; then ${command}; else mkdir node_modules; fi`,
    });
    const run = await install(makeCheckout(good), PATH);
    assertNothingInstalled(run, /This npm does not know the setting allow-(?:remote|git)/u);
  }
});

test("an install that takes too long says so and what to do", withBwrap, async () => {
  const realTimeout = findCommand("timeout");
  const { PATH } = makePrograms({
    npm: `[ "$1" != config ] || exec ${REAL_NPM} "$@"\nexec sleep 60`,
    timeout: `case " $* " in *" npm ci "*) shift 2; exec '${realTimeout}' 1 "$@" ;; *) exec '${realTimeout}' "$@" ;; esac`,
  });
  const run = await install(makeCheckout(good), PATH);
  assertNothingInstalled(run, /took longer than 300 seconds\. Run the job again/u);
});

test("a checkout that brings its packages stays as it is", async () => {
  const made = makeCheckout({
    ...good,
    "node_modules/sample/index.js": "committed\n",
  });
  fs.mkdirSync(path.join(made.checkout, "node_modules/.bin"), {
    recursive: true,
  });
  fs.symlinkSync("../sample/index.js", path.join(made.checkout, "node_modules/.bin/sample"));
  made.commit();
  const run = await install(made);
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /no packages are installed/u);
  assert.equal(run.has("node_modules/sample/index.js"), true);
  assert.equal(run.changed, "");
});

test(
  "nested package-lock.json folders are installed with nested and intermediate ancestor .npmrc hidden",
  withBwrap,
  async () => {
    const run = await install(
      makeCheckout({
        ".gitignore": "**/node_modules/\n",
        "src/.npmrc": "registry=http://127.0.0.1:9/\n",
        "src/lanes-token-broker/package.json": manifest,
        "src/lanes-token-broker/package-lock.json": lock,
        "src/lanes-token-broker/.npmrc": "registry=http://127.0.0.1:9/\n",
      }),
    );
    assert.equal(run.code, 0, run.output);
    assert.match(
      run.read("src/lanes-token-broker/node_modules/sample/index.js"),
      /sample 1\.0\.0/u,
    );
    assert.equal(run.problems, "");
    assert.equal(run.changed, "");
  },
);

test("a tracked symlinked nested package-lock.json is refused", withBwrap, async () => {
  const made = makeCheckout({
    ".gitignore": "**/node_modules/\n",
    "real/package.json": manifest,
    "real/package-lock.json": lock,
    "sub/package.json": manifest,
  });
  fs.symlinkSync("../real/package-lock.json", path.join(made.checkout, "sub/package-lock.json"));
  made.commit();
  const run = await runInstall(made, "npm.sh", { PATH: registry.npmPath });
  assertRefused(run, /sub\/package-lock\.json is not a regular file/u);
});

test(
  "a bad root lockfile is still refused when a valid nested lockfile is present",
  withBwrap,
  async () => {
    const badRootLock = lockOf(workspaceRoot, {
      "node_modules/sample": {
        ...sample,
        resolved: `${elsewhere()}sample-1.0.0.tgz`,
      },
    });
    const made = makeCheckout({
      ".gitignore": "**/node_modules/\n",
      "package.json": workspaceRoot,
      "package-lock.json": badRootLock,
      "member/package.json": member,
      "member/package-lock.json": lock,
    });
    const run = await runInstall(made, "npm.sh", { PATH: registry.npmPath });
    assertRefused(run, /public npm registry tarball/u);
    assert.equal(run.has("node_modules"), false);
    assert.equal(run.has("member/node_modules"), false);
  },
);

test(
  "a nested package-lock.json with local in-repo file: dependencies is skipped with a notice while root and other nested lockfiles install",
  withBwrap,
  async () => {
    const nestedManifest = {
      name: "extraction",
      version: "0.1.0",
      private: true,
      dependencies: {
        "@local/shared": "file:../../vendor/shared",
        sample: "1.0.0",
      },
    };
    const nestedLock = lockOf(nestedManifest, {
      "node_modules/@local/shared": {
        version: "0.1.0",
        resolved: "file:../../vendor/shared",
      },
      "node_modules/sample": sample,
    });
    const run = await install(
      makeCheckout({
        ".gitignore": "**/node_modules/\n",
        "package.json": manifest,
        "package-lock.json": lock,
        "tools/ok/package.json": manifest,
        "tools/ok/package-lock.json": lock,
        "plugins/demo/extraction/package.json": nestedManifest,
        "plugins/demo/extraction/package-lock.json": nestedLock,
        "plugins/vendor/shared/package.json": { name: "@local/shared", version: "0.1.0" },
      }),
    );
    assert.equal(run.code, 0, run.output);
    assert.match(run.output, /::notice::Skipping plugins\/demo\/extraction\/package-lock\.json/u);
    assert.match(run.read("node_modules/sample/index.js"), /sample 1\.0\.0/u);
    assert.match(run.read("tools/ok/node_modules/sample/index.js"), /sample 1\.0\.0/u);
    assert.equal(run.has("plugins/demo/extraction/node_modules"), false);
    assert.equal(run.problems, "");
    assert.equal(run.changed, "");

    const normalizedManifest = {
      name: "normalized-local",
      version: "0.1.0",
      private: true,
      dependencies: {
        "@local/copied": "file:./../shared",
        "@local/linked": "file:../linked",
      },
    };
    const normalizedLock = lockOf(normalizedManifest, {
      "node_modules/@local/copied": { version: "0.1.0", resolved: "file:../shared" },
      "node_modules/@local/linked": { resolved: "../linked", link: true },
      "../linked": { version: "0.1.0" },
    });
    const normalizedRun = await install(
      makeCheckout({
        ".gitignore": "**/node_modules/\n",
        "package.json": manifest,
        "package-lock.json": lock,
        "sub/package.json": normalizedManifest,
        "sub/package-lock.json": normalizedLock,
        "shared/package.json": { name: "@local/copied", version: "0.1.0" },
        "linked/package.json": { name: "@local/linked", version: "0.1.0" },
      }),
    );
    assert.equal(normalizedRun.code, 0, normalizedRun.output);
    assert.match(normalizedRun.output, /::notice::Skipping sub\/package-lock\.json/u);
    assert.match(normalizedRun.read("node_modules/sample/index.js"), /sample 1\.0\.0/u);
    assert.equal(normalizedRun.has("sub/node_modules"), false);
  },
);

test(
  "a root file: dependency, a nested file: escaping the repo, or a nested file: alongside a bad tarball stays refused",
  withBwrap,
  async () => {
    const rootFileManifest = {
      name: "root-file",
      version: "0.1.0",
      private: true,
      dependencies: { "@local/shared": "file:./vendor/shared" },
    };
    const rootFileLock = lockOf(rootFileManifest, {
      "node_modules/@local/shared": { version: "0.1.0", resolved: "file:./vendor/shared" },
    });
    assertNothingInstalled(
      await install(
        makeCheckout({
          ".gitignore": "**/node_modules/\n",
          "package.json": rootFileManifest,
          "package-lock.json": rootFileLock,
        }),
      ),
      /is not a registry version range/u,
    );

    const escapeManifest = {
      name: "escape",
      version: "0.1.0",
      private: true,
      dependencies: { "@local/outside": "file:../../outside" },
    };
    const escapeLock = lockOf(escapeManifest, {
      "node_modules/@local/outside": { version: "0.1.0", resolved: "file:../../outside" },
    });
    assertNothingInstalled(
      await install(
        makeCheckout({
          ".gitignore": "**/node_modules/\n",
          "package.json": manifest,
          "package-lock.json": lock,
          "sub/package.json": escapeManifest,
          "sub/package-lock.json": escapeLock,
        }),
      ),
      /is not a registry version range/u,
    );

    const smuggledManifest = {
      name: "smuggled",
      version: "0.1.0",
      private: true,
      dependencies: {
        "@local/shared": "file:../vendor/shared",
        sample: "1.0.0",
      },
    };
    const smuggledLock = lockOf(smuggledManifest, {
      "node_modules/@local/shared": { version: "0.1.0", resolved: "file:../vendor/shared" },
      "node_modules/sample": { ...sample, resolved: `${elsewhere()}sample-1.0.0.tgz` },
    });
    assertNothingInstalled(
      await install(
        makeCheckout({
          ".gitignore": "**/node_modules/\n",
          "package.json": manifest,
          "package-lock.json": lock,
          "vendor/shared/package.json": { name: "@local/shared", version: "0.1.0" },
          "sub/package.json": smuggledManifest,
          "sub/package-lock.json": smuggledLock,
        }),
      ),
      /is not a registry version range/u,
    );

    const outsideDir = makeTemporaryDirectory("outside-local-dep-");
    writeFiles(outsideDir, { "package.json": { name: "@local/outside", version: "0.1.0" } });
    const symlinkManifest = {
      name: "symlink-escape",
      version: "0.1.0",
      private: true,
      dependencies: { "@local/outside": "file:../outside-link" },
    };
    const symlinkLock = lockOf(symlinkManifest, {
      "node_modules/@local/outside": { version: "0.1.0", resolved: "file:../outside-link" },
    });
    const symlinkCheckout = makeCheckout({
      ".gitignore": "**/node_modules/\n",
      "package.json": manifest,
      "package-lock.json": lock,
      "sub/package.json": symlinkManifest,
      "sub/package-lock.json": symlinkLock,
    });
    fs.symlinkSync(outsideDir, path.join(symlinkCheckout.checkout, "outside-link"));
    symlinkCheckout.commit();
    assertNothingInstalled(await install(symlinkCheckout), /is not a registry version range/u);
  },
);

test(
  "a pre-existing gitignored nested .git directory survives npm.sh while a package-introduced .git is still refused",
  withBwrap,
  async () => {
    const preExisting = makeCheckout({
      ".gitignore": "node_modules/\npublic-games/\n",
      "package.json": manifest,
      "package-lock.json": lock,
    });
    const publicGamesGit = path.join(preExisting.checkout, "public-games", ".git");
    fs.mkdirSync(publicGamesGit, { recursive: true });
    fs.writeFileSync(path.join(publicGamesGit, "HEAD"), "ref: refs/heads/main\n");

    const run = await install(preExisting);
    assert.equal(run.code, 0, run.output);
    assert.match(run.read("node_modules/sample/index.js"), /sample 1\.0\.0/u);
    assert.equal(
      fs.existsSync(path.join(publicGamesGit, "HEAD")),
      true,
      "pre-existing gitignored public-games/.git must be preserved",
    );
    assert.equal(run.problems, "");
    assert.equal(run.changed, "");

    const victimDir = makeTemporaryDirectory("npm-newline-victim-");
    const victimFile = path.join(victimDir, "keep.txt");
    fs.writeFileSync(victimFile, "must survive\n");
    const evilPkg = publish("evil-newline", "1.0.0", {
      [`package/x\n${victimDir}\ny/.git/HEAD`]: "ref: refs/heads/main\n",
    });
    const evilManifest = {
      name: "evil-fixture",
      version: "1.0.0",
      dependencies: { "evil-newline": "1.0.0" },
    };
    const evilLock = lockOf(evilManifest, { "node_modules/evil-newline": evilPkg });
    const evilCheckout = makeCheckout({
      ".gitignore": "node_modules/\npublic-games/\n",
      "package.json": evilManifest,
      "package-lock.json": evilLock,
    });
    const evilPublicGit = path.join(evilCheckout.checkout, "public-games", ".git");
    fs.mkdirSync(evilPublicGit, { recursive: true });
    fs.writeFileSync(path.join(evilPublicGit, "HEAD"), "ref: refs/heads/main\n");

    const evilRun = await install(evilCheckout);
    assertNothingInstalled(evilRun, /a package brings its own \.git/u);
    assert.equal(
      fs.existsSync(victimFile),
      true,
      "outside path named across newlines must survive",
    );
    assert.equal(
      fs.existsSync(path.join(evilPublicGit, "HEAD")),
      true,
      "pre-existing .git must survive",
    );
  },
);
