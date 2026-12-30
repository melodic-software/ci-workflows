import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import {
  ENCODED_CAP,
  encodedLeak,
  findSecret,
  firstHit,
  HIDDEN,
  hitFingerprint,
  locateHit,
  normalize,
  SECRET_PATTERNS,
  scanLeak,
  UNJOINABLE,
  WARN_ONLY,
} from "../actions/scan-upload/leak-scan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCAN_SOURCE = join(HERE, "../actions/scan-upload/leak-scan.mjs");
const REQUEST_CORE = join(HERE, "github-api-client/github-request-core.mjs");
const FIXTURES = join(HERE, "fixtures/scan-upload");

const clean = "# Talk\n\nMerge queues stopped flaky main builds.\n";
const key = `${"gh"}p_${"a".repeat(36)}`;
const wide = (s) => [...s].map((c) => String.fromCodePoint(c.codePointAt(0) + 0xfee0)).join("");
const b64url = (s) => Buffer.from(s).toString("base64url");
const rs256 = [
  b64url('{"alg":"RS256","typ":"JWT"}'),
  b64url('{"sub":"FAKE-not-a-real-token"}'),
  b64url("FAKE sig\xfb\xff".repeat(8)),
].join(".");
const hex = (n) => "0123456789abcdef".repeat(8).slice(0, n);
const stamp = `<!-- rv-gen:view-builder-interactive sha256:${hex(64)} -->`;

const credentials = [
  ["R2 key pair", `r2 ${hex(32)} ${hex(64)}`],
  ["R2 key pair", `"accessKeyId": "${hex(32)}"`],
  ["R2 key pair", `secretAccessKey=${hex(64)}`],
  ["Azure client secret", `secret abc8${"Q~"}${"a".repeat(34)}`],
  ["Cloudflare API token", `${"cfut"}_${"A1".repeat(20)}${hex(8)}`],
  ["Cloudflare API token", `${"cfat"}_${"b2".repeat(20)}${hex(8)}`],
  ["Cloudflare API token", `${"cfk"}_${"c3".repeat(20)}${hex(8)}`],
  ["upload token", `${"pgup"}_${"Zz9-".repeat(10)}`],
  ["npm token", `//registry.npmjs.org/:_authToken=${"npm"}_${"Ab1".repeat(12)}`],
  ["Google API key", `key=${"AI"}za${"Fake_-9".repeat(5)}`],
  [
    "JSON Web Token",
    `bearer ${b64url('{"alg":"none"}')}.${b64url('{"sub":"FAKE"}')}.${"x".repeat(24)}`,
  ],
  [
    "base64-encoded PEM block",
    `key: ${Buffer.from(`${"-".repeat(5)}BEGIN FAKE ${"PRIVATE"} KEY${"-".repeat(5)}\nFAKE`).toString("base64")}`,
  ],
  ["netrc password", `machine api.example.com login fakeuser pass${"word"} fakepassword1`],
  ["netrc password", `${"def"}ault login fakeuser pass${"word"} fakepassword1`],
  ["netrc password", `  pass${"word"} fakepassword1`],
  [
    "Docker registry auth",
    `{"auths":{"r.example.com":{"${"au"}th":"${b64url("fakeuser:fakepass").replace(/[-_]/gu, "A")}"}}}`,
  ],
  [
    "Azure storage account key",
    `DefaultEndpointsProtocol=https;AccountName=fake;Account${"Key"}=${"QUJD".repeat(11)}==`,
  ],
  ["Pulumi access token", `PULUMI_ACCESS_TOKEN=${"pul"}-${hex(40)}`],
  ["GitHub token", `${"ghs"}_123456_${Array(3).fill("FAKE-not_a_token".repeat(10)).join(".")}`],
  ["GitHub token", `${"ghs"}_${Array(3).fill("FAKE-not_a_token".repeat(10)).join(".")}`],
  ["GitHub token", `${"ghs"}_${rs256}`],
  ["GitHub token", `${"ghs"}_123456_${rs256}`],
];

describe("credential patterns", () => {
  test("leak-scan and the GitHub request client match identical credential shapes", () => {
    const extract = (text) =>
      /CREDENTIAL_SHAPES = Object\.freeze\((\[[\s\S]*?\])\);/u
        .exec(text)?.[1]
        .replaceAll(/\/u(?=[,\]])/gu, "/");
    const requestShapes = extract(readFileSync(REQUEST_CORE, "utf8"));
    assert.ok(requestShapes);
    assert.equal(extract(readFileSync(SCAN_SOURCE, "utf8")), requestShapes);
  });

  for (const [label, line] of credentials) {
    test(`a ${label} sample is caught on its line`, () => {
      assert.deepEqual(findSecret(`clean\n${line}`), [label, 2]);
      assert.deepEqual(scanLeak(Buffer.from(`clean\n${line}`)), {
        block: label,
        credential: true,
      });
    });
  }

  test("short JWT-like strings, bare AccountKey=, short netrc passwords and placeholders pass", () => {
    for (const text of [
      "eyJhbGciOi.eyJzdWIiOi.short",
      `Account${"Key"}=<key>`,
      `machine h login u pass${"word"} short`,
      "ghs_job",
      "Bearer ghs_lane",
      "3e7fef0587433cfb07332dbeabf0d79fc0baadf3",
      `sha256 ${hex(64)}`,
    ]) {
      assert.equal(findSecret(text), null, text);
      assert.deepEqual(scanLeak(Buffer.from(text)), {}, text);
    }
  });

  test("the builder stamp's sha256 is not an R2 secret, even beside a 32-hex token", () => {
    assert.equal(findSecret(`${stamp}\n${hex(32)} ${stamp}`), null);
    assert.notEqual(findSecret(`<!-- rv-gen:ghp_${"a".repeat(36)} sha256:${hex(64)} -->`), null);
    assert.notEqual(findSecret(`<!-- rv-gen:sk-ant-${"a".repeat(30)} sha256:${hex(64)} -->`), null);
  });
});

describe("shapes gitleaks misses", () => {
  test("a token split over two lines blocks and locates its starting line", () => {
    const broken = `${"gh"}p_${"a".repeat(18)}\n${"a".repeat(18)}`;
    assert.deepEqual(scanLeak(Buffer.from(`clean\n${broken}\nclean`)), {
      block: "GitHub token",
      credential: true,
    });
    assert.deepEqual(locateHit(Buffer.from(`clean\n${broken}\nclean`), "GitHub token"), {
      line: 2,
    });
    assert.deepEqual(scanLeak(Buffer.from(broken.replace("\n", "\r\n"))), {
      block: "GitHub token",
      credential: true,
    });
    const cfSplit = `${"cfut"}_${"A1".repeat(10)}\n${"A1".repeat(10)}${hex(8)}`;
    assert.deepEqual(scanLeak(Buffer.from(cfSplit)), {
      block: "Cloudflare API token",
      credential: true,
    });
  });

  test("a token split by HTML tags or entities blocks", () => {
    const split = `${"gh"}p_<span>${"a".repeat(18)}</span><b class="x">${"a".repeat(18)}</b>`;
    assert.deepEqual(scanLeak(Buffer.from(`clean\n${split}`)), {
      block: "GitHub token",
      credential: true,
    });
    assert.deepEqual(findSecret(`${"gh"}p_<b>${"a".repeat(18)}\n${"a".repeat(18)}</b>`), [
      "GitHub token",
      1,
    ]);
    assert.deepEqual(scanLeak(Buffer.from(`${"gh"}&#x70;&#95;${"a".repeat(36)}`)), {
      block: "GitHub token",
      credential: true,
    });
    assert.deepEqual(scanLeak(Buffer.from(`${"gh"}p_${"a".repeat(18)}<<b>i>${"a".repeat(18)}`)), {
      block: "GitHub token",
      credential: true,
    });
    assert.deepEqual(
      scanLeak(Buffer.from(`${"gh"}p_${"a".repeat(18)}&lt;i&gt;${"a".repeat(18)}`)),
      { block: "GitHub token", credential: true },
    );
  });

  test("an R2 key pair (32-hex + 64-hex on one line) blocks, while separate lines pass", () => {
    assert.deepEqual(scanLeak(Buffer.from(`pair ${hex(32)} ${hex(64)}\n`)), {
      block: "R2 key pair",
      credential: true,
    });
    assert.deepEqual(scanLeak(Buffer.from(`"md5": "${hex(32)}",\n"sha256": "${hex(64)}"\n`)), {});
  });
});

describe("normalization and encoding", () => {
  test("zero-width chars, soft hyphens, fullwidth lookalikes, and JSON \\u escapes block", () => {
    for (const code of [0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0xad]) {
      const mark = String.fromCodePoint(code);
      assert.deepEqual(
        scanLeak(Buffer.from(`${"gh"}p_${"a".repeat(18)}${mark}${"a".repeat(18)}`, "utf8")),
        { block: "GitHub token", credential: true },
      );
    }
    assert.deepEqual(scanLeak(Buffer.from(wide(key), "utf8")), {
      block: "GitHub token",
      credential: true,
    });
    assert.deepEqual(scanLeak(Buffer.from(`${"gh"}\\u0070_${"a".repeat(36)}`)), {
      block: "GitHub token",
      credential: true,
    });
  });

  test("a token immediately following JSON-escaped \\n, \\r, or \\t blocks", () => {
    const json = (text) => Buffer.from(JSON.stringify({ text }));
    for (const sep of ["\n", "\r", "\t", "\r\n"]) {
      assert.deepEqual(scanLeak(json(`intro${sep}${key} end`)), {
        block: "GitHub token",
        credential: true,
      });
    }
    assert.deepEqual(scanLeak(json(`C:\\dir\\\n${key}`)), {
      block: "GitHub token",
      credential: true,
    });
    const doubleJson = Buffer.from(
      JSON.stringify({ payload: JSON.stringify({ text: `intro\n${key}` }) }),
    );
    assert.deepEqual(scanLeak(doubleJson), {
      block: "GitHub token",
      credential: true,
    });
    const aws = `${"AKIA"}${"Q".repeat(16)}`;
    const doubleJsonAws = Buffer.from(
      JSON.stringify({ payload: JSON.stringify({ text: `intro\n${aws}` }) }),
    );
    assert.deepEqual(scanLeak(doubleJsonAws), {
      block: "AWS access key",
      credential: true,
    });
    assert.deepEqual(scanLeak(json(`${clean}\tindented\r\n`)), {});
  });

  test("plain secret assignments warn, while hidden or escaped ones block", () => {
    const value = `"${"hunter2".repeat(2)}"`;
    assert.deepEqual(scanLeak(Buffer.from(`${"sec"}ret = ${value}`)), { warn: true });
    assert.deepEqual(scanLeak(Buffer.from(`${"pass"}word \\= ${value}`)), {
      block: HIDDEN,
      credential: false,
    });
    assert.deepEqual(scanLeak(Buffer.from(`<td>myTok&#101;n="Zx9Qw7Lp3Rt5"</td>`)), {
      block: HIDDEN,
      credential: false,
    });
    assert.deepEqual(scanLeak(Buffer.from(`api_${"tok"}en: "your-api-token-here"`)), {});
  });

  test("base64-wrapped tokens block up to depth 2 and respect cap", () => {
    const seeded = (seed, n) => {
      const out = [];
      for (
        let block = createHash("sha256").update(seed).digest();
        out.length * 32 < n;
        block = createHash("sha256").update(block).digest()
      ) {
        out.push(block);
      }
      return Buffer.concat(out).subarray(0, n);
    };
    const token = `${"gh"}p_${seeded("ghp body", 18).toString("hex")}`;
    const b64 = (s) => Buffer.from(s).toString("base64");
    const blocked = { block: "GitHub token", credential: true };

    assert.deepEqual(scanLeak(Buffer.from(`{"header": "${b64(`user:${token}`)}"}\n`)), blocked);
    assert.deepEqual(scanLeak(Buffer.from(`data: ${b64(b64(token))}\n`)), blocked);
    assert.equal(encodedLeak(b64(b64(token)), { depth: 1 }), null);
    assert.deepEqual(locateHit(Buffer.from(`one\ntwo\n"${b64(token)}"\n`), "GitHub token"), {
      line: 3,
    });

    const gzip = gzipSync(Buffer.from(`${"lorem ipsum dolor ".repeat(200)}${token}`));
    assert.deepEqual(scanLeak(Buffer.from(`{"image": "${gzip.toString("base64")}"}\n`)), {});

    const filler = b64("x".repeat(3000));
    assert.equal(encodedLeak(`${filler}\n${b64(token)}`, { cap: 1000 }), null);
    assert.equal(encodedLeak(`${b64(token)}\n${filler}`, { cap: 1000 }), "GitHub token");
    assert.ok(ENCODED_CAP > 0);
  });

  test("hitFingerprint hides sensitive file names and escapes markup", () => {
    assert.equal(
      hitFingerprint(Buffer.from(`a\n${key}\n`), "GitHub token", "out/result.md"),
      "- rule `GitHub token`, path `out/result.md`, line 2\n",
    );
    assert.equal(
      hitFingerprint(Buffer.from(`${key}\n`), "GitHub token", `${key}.txt`),
      "- rule `GitHub token`, path `a file name`, line 1\n",
    );
  });
});

describe("fold corpus", () => {
  const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  const legacy = (text) =>
    text
      .replace(/<[^<>]*>/gu, "")
      .replace(
        /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/giu,
        (_, hexDigits, dec, name) => {
          if (name) return NAMED[name.toLowerCase()];
          const n = hexDigits ? Number.parseInt(hexDigits, 16) : Number.parseInt(dec, 10);
          return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : "";
        },
      )
      .replace(/\\\\/gu, "\\");
  const shapes = readFileSync(join(FIXTURES, "fold-shapes.txt"), "utf8");
  const witnesses = readFileSync(join(FIXTURES, "fold-witnesses.txt"), "utf8");
  const corpus = [
    ["fold-shapes.txt", shapes],
    ["fold-witnesses.txt", witnesses],
  ];

  test("every shape line folds differently under normalize and legacy", () => {
    const lines = shapes.split("\n").filter(Boolean);
    assert.ok(lines.length > 0);
    assert.deepEqual(
      lines.filter((line) => normalize(line) === legacy(line)),
      [],
    );
  });

  test("every corpus line passes both line-by-line and with joined pairs", () => {
    const lines = witnesses.split("\n");
    for (const label of UNJOINABLE) {
      const [, re] = SECRET_PATTERNS.find(([l]) => l === label);
      assert.ok(
        lines.slice(1).some((line, i) => re.test(lines[i] + line)),
        `no witness pair joins into ${label}`,
      );
    }
    const labels = SECRET_PATTERNS.map(([label]) => label);
    for (const label of [WARN_ONLY, ...UNJOINABLE]) assert.ok(labels.includes(label), label);
    for (const [name, text] of corpus) {
      assert.equal(firstHit(SECRET_PATTERNS, text), null, name);
      assert.equal(findSecret(text), null, name);
    }
  });
});
