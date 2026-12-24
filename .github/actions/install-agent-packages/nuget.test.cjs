"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const {
  assertRefused,
  findCommand,
  makeCheckout,
  makePrograms,
  oneSecondTimeout,
  runInstall,
  withBwrap,
  writeFiles,
} = require("./checkout-fixture.cjs");

const elsewhere = makeTemporaryDirectory("no-dotnet-project-");
const findSdk = () => {
  const dotnet = fs.realpathSync(findCommand("dotnet"));
  const version = execFileSync(dotnet, ["--version"], { cwd: elsewhere, encoding: "utf8" }).trim();
  return { dotnet, version };
};
const hasDotnet = spawnSync("bash", ["-c", "command -v dotnet"]).status === 0;
const withDotnet = { skip: withBwrap.skip || (!hasDotnet && !process.env.CI && "no .NET SDK") };
const SDK = withDotnet.skip ? { dotnet: "", version: "" } : findSdk();
const framework = `net${SDK.version.split(".")[0]}.0`;

const sdkRoot = makeTemporaryDirectory("dotnet-root-");
const feed = path.join(sdkRoot, "feed");
const nugetConfig = (source) =>
  `<configuration><packageSources><clear /><add key="only" value="${source}" /></packageSources></configuration>`;
writeFiles(sdkRoot, { "feed/.keep": "", "nuget.config": nugetConfig(feed) });
fs.writeFileSync(
  path.join(sdkRoot, "dotnet"),
  `#!/usr/bin/env bash
env >"$NUGET_PACKAGES/environment"
for argument; do
  shift
  [[ $argument != */nuget.config ]] || argument='${sdkRoot}/nuget.config'
  set -- "$@" "$argument"
done
exec '${SDK.dotnet}' "$@"
`,
  { mode: 0o755 },
);

function publish(id, version) {
  const props = `<Project><PropertyGroup><DefineConstants>$(DefineConstants);SAMPLE</DefineConstants></PropertyGroup></Project>`;
  const source = writeFiles(makeTemporaryDirectory("nuget-package-"), {
    [`${id}.nuspec`]: `<package><metadata><id>${id}</id><version>${version}</version><authors>test</authors><description>test</description></metadata></package>`,
    [`build/${id}.props`]: props,
  });
  const file = path.join(feed, `${id}.${version}.nupkg`);
  execFileSync("python3", ["-m", "zipfile", "-c", file, `${id}.nuspec`, "build"], { cwd: source });
  const contentHash = createHash("sha512").update(fs.readFileSync(file)).digest("base64");
  return { type: "Direct", requested: `[${version}, )`, resolved: version, contentHash };
}

const sample = publish("Sample", "1.0.0");
const lockOf = (packages, target = framework) => ({
  version: 2,
  dependencies: { [target]: packages },
});
const project = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>${framework}</TargetFramework>
    <OutputType>Exe</OutputType>
    <RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>
  </PropertyGroup>
  <ItemGroup><PackageReference Include="Sample" Version="1.0.0" /></ItemGroup>
</Project>`;
const ranTarget = `<Project>
  <Target Name="Ran" BeforeTargets="Restore;CollectPackageReferences">
    <Touch Files="$(MSBuildThisFileDirectory)ran" AlwaysCreate="true" />
  </Target>
</Project>`;
const good = {
  ".gitignore": "bin/\nobj/\nran\n",
  "global.json": { sdk: { version: "1.0.100", paths: ["planted"] } },
  "nuget.config": nugetConfig("missing"),
  "app/app.csproj": project,
  "app/packages.lock.json": lockOf({ Sample: sample }),
  "app/Program.cs":
    '#if SAMPLE\nSystem.Console.WriteLine("built with Sample");\n#endif\nreturn 0;\n',
};

const install = (files, sdkVersion = SDK.version, env = {}) => {
  const made = files.checkout ? files : makeCheckout(files);
  const added = path.join(made.root, "github-path");
  return runInstall(made, "nuget.sh", {
    DOTNET_ROOT: sdkVersion ? sdkRoot : undefined,
    DOTNET_SDK_VERSION: sdkVersion,
    GITHUB_PATH: added,
    ...env,
  }).then((run) => ({
    ...run,
    checkout: made.checkout,
    bin: fs.existsSync(added) ? fs.readFileSync(added, "utf8").trim() : "",
  }));
};

function assertOnlyTheCommand(run, reason) {
  assertRefused(run, reason, ["agent-dotnet"]);
  const agent = path.join(run.temp, "agent-dotnet");
  assert.equal(run.bin, path.join(agent, "bin"));
  assert.equal(fs.existsSync(path.join(run.bin, "dotnet")), true);
  assert.deepEqual(fs.readdirSync(path.join(agent, "packages")), []);
}

test("the locked packages are fetched without evaluating the repository", withDotnet, async () => {
  const run = await install({ ...good, "Directory.Build.targets": ranTarget });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.has("ran"), false);
  assert.equal(run.problems, "");
  assert.equal(run.changed, "");
  assert.deepEqual(fs.readdirSync(run.temp), ["agent-dotnet"]);
  assert.equal(run.bin, path.join(run.temp, "agent-dotnet/bin"));
  const packages = path.join(run.temp, "agent-dotnet/packages");
  assert.equal(fs.existsSync(path.join(packages, "sample/1.0.0/sample.nuspec")), true);
  const environment = fs.readFileSync(path.join(packages, "environment"), "utf8");
  assert.doesNotMatch(environment, /planted-token|RUNNER_TEMP/u);
});

test("the agent's dotnet builds and runs with these packages only", withDotnet, async () => {
  const run = await install({ ...good, "global.json": {} });
  assert.equal(run.code, 0, run.output);
  const output = execFileSync("dotnet", ["run", "--project", "app"], {
    cwd: run.checkout,
    encoding: "utf8",
    env: { PATH: `${run.bin}:${process.env.PATH}`, TMPDIR: run.temp, HOME: "/dev/null" },
  });
  assert.match(output, /built with Sample/u);
});

test("a lock file for a framework without its own packs is fetched too", withDotnet, async () => {
  const run = await install({
    ...good,
    "app/packages.lock.json": lockOf({ Sample: sample }, ".NETStandard,Version=v2.0"),
  });
  assert.equal(run.code, 0, run.output);
  assert.equal(fs.existsSync(path.join(run.temp, "agent-dotnet/packages/sample/1.0.0")), true);
});

test("a package that does not match its hash is not left behind", withDotnet, async () => {
  const contentHash = Buffer.alloc(64).toString("base64");
  const lock = lockOf({ Sample: { ...sample, contentHash } });
  const run = await install({ ...good, "app/packages.lock.json": lock });
  assertOnlyTheCommand(run, /sample 1\.0\.0 does not match the hash in the lock file/u);
});

test("a package that the registry does not have is named", withDotnet, async () => {
  const lock = lockOf({ Missing: { ...sample, resolved: "2.0.0" } });
  assertOnlyTheCommand(
    await install({ ...good, "app/packages.lock.json": lock }),
    /error NU1101: .*missing/iu,
  );
});

test("a lock file that could do more than name packages is refused", async () => {
  const { contentHash } = sample;
  for (const [lock, reason] of [
    [lockOf({ "../x": sample }), /app\/packages\.lock\.json names an invalid package/u],
    [lockOf({ Sample: { ...sample, resolved: "$(HOME)" } }), /names an invalid package/u],
    [lockOf({ Sample: { type: "Direct", resolved: "1.0.0" } }), /names an invalid package/u],
    [lockOf({ Sample: { ...sample, contentHash: "short" } }), /names an invalid package/u],
    [lockOf({}, `${framework}/"/>`), /names an invalid runtime/u],
    ["planted content", /app\/packages\.lock\.json is not a readable lock file/u],
  ]) {
    const run = await install({ ...good, "app/packages.lock.json": lock }, "1.0.100");
    assertOnlyTheCommand(run, reason);
    assert.doesNotMatch(run.output, /planted/u);
  }
  const other = {
    ...sample,
    contentHash: contentHash.replace(/^./u, (c) => (c === "a" ? "b" : "a")),
  };
  const twice = { ...good, "b/packages.lock.json": lockOf({ sample: other }) };
  assertOnlyTheCommand(await install(twice, "1.0.100"), /two hashes for sample 1\.0\.0/u);
});

test("a lock file that is a link is refused", async () => {
  const made = makeCheckout({ ...good, "real.json": lockOf({ Sample: sample }) });
  fs.mkdirSync(path.join(made.checkout, "b"));
  fs.symlinkSync("../real.json", path.join(made.checkout, "b/packages.lock.json"));
  made.commit();
  assertOnlyTheCommand(
    await install(made, "1.0.100"),
    /b\/packages\.lock\.json is not a readable/u,
  );
});

test("a restore that takes too long says so and what to do", withBwrap, async () => {
  const { bin, PATH } = makePrograms({ dotnet: "exec sleep 60", timeout: oneSecondTimeout });
  const run = await install(good, "1.0.100", { DOTNET_ROOT: bin, PATH });
  assertOnlyTheCommand(run, /took longer than 120 seconds\. Run the job again/u);
});

test("without an SDK, the problem names the failed step and both causes", async () => {
  const run = await install(good, "");
  assertRefused(run, /step "Set up \.NET".*download.*run the job again.*correct global\.json/u);
  assert.equal(run.bin, "");
});

test("the packages come from nuget.org only", () => {
  const config = fs.readFileSync(path.join(__dirname, "nuget.config"), "utf8");
  assert.match(config, /<packageSources>\s*<clear \/>/u);
  assert.deepEqual(config.match(/(?<=<add .*value=")[^"]*/gu), [
    "https://api.nuget.org/v3/index.json",
  ]);
});

test("a repository without lock files still gets the dotnet command", async () => {
  const run = await install({ "global.json": {} }, "1.0.100");
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /no NuGet packages are installed/u);
  assert.equal(fs.existsSync(path.join(run.bin, "dotnet")), true);
});

function callDotnet(args, globalJson = {}) {
  const root = writeFiles(makeTemporaryDirectory("agent-dotnet-"), {
    "work/global.json": globalJson,
    "work/deep/.keep": "",
  });
  for (const folder of ["bin", "sdk"]) fs.mkdirSync(path.join(root, folder));
  fs.copyFileSync(path.join(__dirname, "dotnet.sh"), path.join(root, "bin/dotnet"));
  fs.writeFileSync(path.join(root, "sdk/dotnet"), '#!/bin/sh\necho "args: $*"\nenv\n', {
    mode: 0o755,
  });
  return {
    root,
    ...spawnSync("bash", [path.join(root, "bin/dotnet"), ...args], {
      cwd: path.join(root, "work/deep"),
      encoding: "utf8",
      env: { PATH: process.env.PATH, TMPDIR: root, HOME: "/dev/null", XDG_DATA_HOME: "/dev/null" },
    }),
  };
}

test("the agent's dotnet keeps its files in the temporary folder", () => {
  const { root, stdout } = callDotnet(["--info"]);
  assert.match(stdout, /^args: --info$/mu);
  assert.ok(stdout.includes(`\nHOME=${root}/dotnet-home\n`), stdout);
  assert.ok(stdout.includes(`\nNUGET_PACKAGES=${root}/packages\n`), stdout);
  assert.ok(stdout.includes(`\nDOTNET_ROOT=${root}/sdk\n`), stdout);
  assert.doesNotMatch(stdout, /XDG_DATA_HOME/u);
  assert.equal(fs.existsSync(path.join(root, "dotnet-home")), true);
});

test("the agent's dotnet starts no helper process and asks no server", () => {
  const { stdout } = callDotnet(["build"]);
  for (const setting of [
    "BuildInParallel=false",
    "MSBUILDDISABLENODEREUSE=1",
    "UseSharedCompilation=false",
    "EnableSourceControlManagerQueries=false",
    "NuGetAudit=false",
  ]) {
    assert.ok(stdout.includes(`\n${setting}\n`), `${setting} is missing in ${stdout}`);
  }
});

test("the agent's dotnet builds on one node and refuses what needs a socket", () => {
  const mtp = { test: { runner: "Microsoft.Testing.Platform" } };
  for (const [args, passed] of [
    ["build app -c Release", "build -m:1 app -c Release"],
    ["restore", "restore -m:1"],
    ["test app", "test -m:1 app"],
    ["run --project app -- build", "run --project app -- build"],
    ["format whitespace --folder .", "format whitespace --folder ."],
  ]) {
    const { status, stdout } = callDotnet(args.split(" "));
    assert.equal(status, 0);
    assert.equal(stdout.split("\n")[0], `args: ${passed}`);
  }
  for (const [args, globalJson, instead] of [
    [["test", "--no-build"], mtp, /dotnet run --project <test project>/u],
    [["format"], {}, /dotnet format whitespace --folder/u],
  ]) {
    const { status, stdout, stderr } = callDotnet(args, globalJson);
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, instead);
  }
});
