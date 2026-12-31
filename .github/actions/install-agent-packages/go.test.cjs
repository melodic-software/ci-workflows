"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  assertReadableByAgent,
  assertRefused,
  makeCheckout,
  makePrograms,
  runInstall,
  withBwrap,
} = require("./checkout-fixture.cjs");

function fakeGo() {
  return makePrograms({
    go: `
mkdir -p "$GOMODCACHE/cache"
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$PWD" "$GOPROXY" "$GOTOOLCHAIN" "$GOWORK" "$*" >>"$GOMODCACHE/cache/go.log"
touch "$GOMODCACHE/cache/downloaded"
`,
  });
}

test(
  "nested go.sum modules are downloaded inside bwrap, and an agent that gets only PATH uses them",
  withBwrap,
  async () => {
    const made = makeCheckout({
      "go.work": "go 1.24.0\n\nuse ./evil\n",
      "tools/claude-statusline/go.mod": "module example.com/statusline\n\ngo 1.24.0\n",
      "tools/claude-statusline/go.sum": "example.com/dep v1.0.0 h1:abc=\n",
    });
    const pathFile = path.join(made.root, "github-path");
    const { PATH } = fakeGo();

    const run = await runInstall(made, "go.sh", { PATH, GITHUB_PATH: pathFile });
    assert.equal(run.code, 0, run.output);
    assert.equal(run.problems, "");
    assert.equal(run.changed, "");
    const log = path.join(run.temp, "agent-go/mod/cache/go.log");
    assert.match(
      fs.readFileSync(log, "utf8"),
      /tools\/claude-statusline\thttps:\/\/proxy\.golang\.org\tlocal\toff\tmod download/u,
    );
    const agentPath = `${fs.readFileSync(pathFile, "utf8").trim()}:${PATH}`;
    execFileSync("go", ["build", "./..."], { cwd: made.root, env: { PATH: agentPath } });
    assert.match(fs.readFileSync(log, "utf8"), /\toff\tlocal\t\tbuild \.\/\.\.\.\n$/u);
    await assertReadableByAgent(run.temp, "agent-go");
  },
);

test("go.mod with a safe in-repository relative replace is allowed", withBwrap, async () => {
  const made = makeCheckout({
    "shared/go.mod": "module example.com/shared\n\ngo 1.24.0\n",
    "tools/app/go.mod":
      "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/shared => ../../shared\n",
    "tools/app/go.sum": "example.com/dep v1.0.0 h1:abc=\n",
  });
  const { PATH } = fakeGo();

  const run = await runInstall(made, "go.sh", { PATH });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.problems, "");
});

for (const [label, goMod] of Object.entries({
  "single-line relative replace":
    "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => ../../outside\n",
  "multi-line replace block":
    "module example.com/app\n\ngo 1.24.0\n\nreplace (\n\texample.com/x => ../../outside\n)\n",
  "quoted absolute replace":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "/etc/passwd"\n',
  "backtick-quoted replace":
    "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => `../../outside`\n",
  "quoted double-slash replace":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "..//..//outside"\n',
  "quoted path with space":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "./a b/../../outside"\n',
  "escaped replace path":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "\\x2e./../outside"\n',
})) {
  test(`go.mod with a ${label} is refused`, withBwrap, async () => {
    const made = makeCheckout({
      "app/go.mod": goMod,
      "app/go.sum": "example.com/x v1.0.0 h1:abc=\n",
    });
    const { PATH } = fakeGo();

    const run = await runInstall(made, "go.sh", { PATH });
    assertRefused(run, /replace directive|quoted or escaped replace/u);
  });
}

test("go.mod replace whose target go.mod is a symlink is refused", withBwrap, async () => {
  const made = makeCheckout({
    "outside.mod": "module example.com/outside\n\ngo 1.24.0\n",
    "tools/app/go.mod":
      "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/shared => ../../shared\n",
    "tools/app/go.sum": "example.com/dep v1.0.0 h1:abc=\n",
  });
  fs.mkdirSync(path.join(made.checkout, "shared"), { recursive: true });
  fs.symlinkSync("../outside.mod", path.join(made.checkout, "shared/go.mod"));
  made.commit();
  const { PATH } = fakeGo();

  const run = await runInstall(made, "go.sh", { PATH });
  assertRefused(run, /regular go\.mod file/u);
});
