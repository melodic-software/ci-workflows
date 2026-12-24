import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("resolve-effective-config.sh", import.meta.url));
const FULL_CONFIG =
  'rules:\n  unpinned-uses:\n    config:\n      policies:\n        "*": hash-pin\n';
const STEP_OVERLAY = "rules:\n  github-app:\n    ignore:\n      - release.yml#token\n";
const TOKEN_JOB = "jobs:\n  publish:\n    steps:\n      - id: token\n        uses: x/y@v1\n";
const NO_TOKEN_JOB = "jobs:\n  publish:\n    steps:\n      - run: 'true'\n";

type Overlays = {
  base: string;
  localBase?: string;
  head: Record<string, string>;
};

function resolve(context: TestContext, { base, localBase, head }: Overlays) {
  const root = mkdtempSync(path.join(tmpdir(), "zizmor-effective-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
    return target;
  };
  write("temp/zizmor-base-config.yml", base);
  write("standards/.github/zizmor.yaml", FULL_CONFIG);
  for (const [file, text] of Object.entries(head)) {
    write(`checkout/${file}`, text);
  }
  const output = write("output", "");
  const { status, stdout, stderr } = spawnSync("bash", [SCRIPT], {
    cwd: path.join(root, "checkout"),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: path.join(root, "temp"),
      GITHUB_OUTPUT: output,
      CALLER_CONFIG: path.join(root, "temp", "zizmor-base-config.yml"),
      LOCAL_OVERLAY:
        localBase === undefined ? "" : write("temp/zizmor-base-local-overlay.yml", localBase),
      STANDARDS_CHECKOUT: path.join(root, "standards"),
    },
  });
  const config = /^config=(.+)$/mu.exec(readFileSync(output, "utf8"))?.[1];
  return {
    status,
    log: stdout + stderr,
    config: config && readFileSync(config, "utf8"),
  };
}

const LAYOUTS = [
  {
    layout: "overlay config",
    base: { base: STEP_OVERLAY },
    entryFile: ".github/zizmor.yaml",
    headFiles: {},
  },
  {
    layout: "full config with a local overlay",
    base: { base: FULL_CONFIG, localBase: STEP_OVERLAY },
    entryFile: ".github/zizmor-local.yaml",
    headFiles: { ".github/zizmor.yaml": FULL_CONFIG },
  },
];

test("a base step entry is resolved against the checked-out workflow", (context) => {
  for (const { layout, base, entryFile, headFiles } of LAYOUTS) {
    const { status, log, config } = resolve(context, {
      ...base,
      head: {
        ...headFiles,
        [entryFile]: STEP_OVERLAY,
        ".github/workflows/release.yml": `# moved\n${TOKEN_JOB}`,
      },
    });
    assert.equal(status, 0, `${layout}: ${log}`);
    assert.match(String(config), /^ {6}- release\.yml:6$/mu, layout);
  }
});

test("removing the step fails until its entry, or the overlay file, is removed too", (context) => {
  for (const { layout, base, entryFile, headFiles } of LAYOUTS) {
    const head = {
      ...headFiles,
      ".github/workflows/release.yml": NO_TOKEN_JOB,
    };
    const kept = resolve(context, {
      ...base,
      head: { ...head, [entryFile]: STEP_OVERLAY },
    });
    assert.equal(kept.status, 1, layout);
    assert.match(kept.log, /delete the entry in the same change/u, layout);

    const removed = resolve(context, { ...base, head });
    assert.equal(removed.status, 0, `${layout}: ${removed.log}`);
    assert.match(removed.log, /release\.yml#token: dropped/u, layout);
    assert.doesNotMatch(String(removed.config), /release\.yml/u, layout);
  }
});

test("the change that adds the first local overlay is checked, and its entry waits for the base", (context) => {
  const add = (entries: string) =>
    resolve(context, {
      base: FULL_CONFIG,
      head: {
        ".github/zizmor.yaml": FULL_CONFIG,
        ".github/zizmor-local.yaml": entries,
        ".github/workflows/release.yml": TOKEN_JOB,
      },
    });
  const wrong = add(STEP_OVERLAY.replace("#token", "#nope"));
  assert.equal(wrong.status, 1);
  assert.match(wrong.log, /has no block-style step with id "nope"/u);

  const full = add(FULL_CONFIG);
  assert.equal(full.status, 1);
  assert.match(
    full.log,
    /^merge-config: \.github\/zizmor-local\.yaml:2: .+ found disallowed rule "unpinned-uses"\. Fix: delete that rule/mu,
  );

  const right = add(STEP_OVERLAY);
  assert.equal(right.status, 0, right.log);
  assert.match(right.log, /release\.yml#token: not applied, because /u);
  assert.equal(right.config, FULL_CONFIG);
});

test("a broken overlay on the base branch is named as the copy it was read from", (context) => {
  const { status, log } = resolve(context, {
    base: "rules:\n  artipacked:\n    ignore:\n      - release.yml\n",
    head: {
      ".github/zizmor.yaml": STEP_OVERLAY,
      ".github/workflows/release.yml": TOKEN_JOB,
    },
  });
  assert.equal(status, 1);
  assert.match(
    log,
    /zizmor-base-config\.yml \(copied from the base branch\):2: .+ found disallowed rule "artipacked"/u,
  );
});

test("a rename drops the old entry and says how to introduce the new one", (context) => {
  for (const { layout, base, entryFile, headFiles } of LAYOUTS) {
    const { status, log, config } = resolve(context, {
      ...base,
      head: {
        ...headFiles,
        [entryFile]: STEP_OVERLAY.replace("#token", "#mint"),
        ".github/workflows/release.yml": TOKEN_JOB.replace("token", "mint"),
      },
    });
    assert.equal(status, 0, `${layout}: ${log}`);
    assert.match(log, /release\.yml#token: dropped/u, layout);
    assert.match(
      log,
      /release\.yml#mint: not applied, .+widen the token in a second change/u,
      layout,
    );
    assert.doesNotMatch(String(config), /release\.yml/u, layout);
  }
});
