"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  InstallError,
  SIGNING_KEY_FINGERPRINT,
  install,
} = require("./install.cjs");

const RELEASES = "https://downloads.claude.ai/claude-code-releases";
const BINARY = "claude binary\n";
const CHECKSUM = crypto.createHash("sha256").update(BINARY).digest("hex");
const manifestFor = (version) => ({
  version,
  platforms: {
    "linux-x64": { binary: "claude", checksum: CHECKSUM },
    "linux-arm64": { binary: "claude", checksum: CHECKSUM },
    "win32-x64": { binary: "claude.exe", checksum: CHECKSUM },
  },
});
const signedBy = (fingerprint) =>
  `[GNUPG:] GOODSIG ${fingerprint.slice(-16)} x\n[GNUPG:] VALIDSIG ${fingerprint} 2026-01-01 1 0 4 0 1 10 00 ${fingerprint}\n`;

function world(
  t,
  {
    wanted = "latest",
    platform = "linux-x64",
    latest = "9.9.9\n",
    manifest = manifestFor,
    binary = BINARY,
    curl = { status: 0 },
    gpg = { status: 0, stdout: signedBy(SIGNING_KEY_FINGERPRINT) },
    cli = { status: 0, stdout: "9.9.9 (Claude Code)\n" },
  } = {},
) {
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-claude-"));
  t.after(() => fs.rmSync(installDir, { recursive: true, force: true }));
  const urls = [];
  const ran = [];
  const body = (url) => {
    if (url.endsWith("/latest")) return latest;
    if (url.endsWith("/manifest.json"))
      return JSON.stringify(manifest(url.split("/").at(-2)));
    return /\/claude(?:\.exe)?$/u.test(url) ? binary : "data";
  };
  const spawn = (command, args) => {
    if (command === "curl") {
      const url = args.at(-1);
      urls.push(url);
      if (curl.status === 0)
        fs.writeFileSync(args[args.indexOf("-o") + 1], body(url));
      return curl;
    }
    if (command === "gpg")
      return args.includes("--verify") ? gpg : { status: 0 };
    ran.push(command);
    return cli;
  };
  return {
    installDir,
    urls,
    ran,
    run: () => install({ wanted, installDir, spawn, platform }),
  };
}

for (const [platform, binary] of [
  ["linux-x64", "claude"],
  ["linux-arm64", "claude"],
  ["win32-x64", "claude.exe"],
]) {
  test(`installs the latest signed ${platform} binary`, (t) => {
    const w = world(t, { platform });
    const cliPath = path.join(w.installDir, binary);
    assert.deepEqual(w.run(), { version: "9.9.9", cliPath });
    assert.deepEqual(w.urls, [
      `${RELEASES}/latest`,
      "https://downloads.claude.ai/keys/claude-code.asc",
      `${RELEASES}/9.9.9/manifest.json`,
      `${RELEASES}/9.9.9/manifest.json.sig`,
      `${RELEASES}/9.9.9/${platform}/${binary}`,
    ]);
    assert.deepEqual(w.ran, [cliPath]);
    assert.deepEqual(fs.readdirSync(w.installDir), [binary]);
  });
}

test("an exact version is installed without asking which one is latest", (t) => {
  const w = world(t, { wanted: "9.8.7" });
  assert.equal(w.run().version, "9.8.7");
  assert.equal(w.urls.includes(`${RELEASES}/latest`), false);
  assert.ok(w.urls.includes(`${RELEASES}/9.8.7/manifest.json`));
});

for (const [name, options, pattern] of [
  [
    "a changed manifest",
    { gpg: { status: 1, stdout: "[GNUPG:] BADSIG BAA929FF1A7ECACE x\n" } },
    /gpg --verify of the release manifest failed/u,
  ],
  [
    "a manifest signed by another key",
    { gpg: { status: 0, stdout: signedBy("A".repeat(40)) } },
    /not signed by key/u,
  ],
  [
    "a binary with the wrong checksum",
    { binary: "changed\n" },
    /does not match the signed 9\.9\.9 manifest/u,
  ],
  [
    "a manifest for another version",
    { manifest: () => manifestFor("9.9.8") },
    /for "9\.9\.8", not 9\.9\.9/u,
  ],
  [
    "a platform the manifest does not list",
    { platform: "linux-riscv64" },
    /no linux-riscv64 checksum/u,
  ],
  [
    "a binary name that is a path",
    {
      manifest: (version) => ({
        version,
        platforms: { "linux-x64": { binary: "../claude", checksum: CHECKSUM } },
      }),
    },
    /invalid linux-x64 binary name/u,
  ],
  [
    "no network",
    { curl: { status: 6 } },
    /download .*\/latest failed \(exit 6\)/u,
  ],
  [
    "a latest answer that is not a version",
    { latest: "<html>" },
    /exact major\.minor\.patch/u,
  ],
  ["a version range", { wanted: "^9.9.9" }, /exact major\.minor\.patch/u],
]) {
  test(`fails closed on ${name}`, (t) => {
    const w = world(t, options);
    assert.throws(
      w.run,
      (error) => error instanceof InstallError && pattern.test(error.message),
    );
    assert.deepEqual(w.ran, []);
    assert.deepEqual(fs.readdirSync(w.installDir), []);
  });
}
