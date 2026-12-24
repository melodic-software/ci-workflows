const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const COPIES = ["packages/automation-core/src/shared/runtime/token-redaction.ts"];
const SUMMARIES = [
  "packages/automation-core/src/capabilities/pull-request-review/finding-summary.ts",
];
const load = (file) => import(pathToFileURL(path.join(ROOT, file)).href);

const filler = (length) => "Ab1".repeat(length).slice(0, length);
const JWT = [`eyJ${filler(20)}`, filler(30), filler(20)].join(".");
const bs = (n) => "\\".repeat(n);
const TOKENS = [
  ...["ghp", "gho", "ghu", "ghs", "ghr"].map((p) => `${p}_${filler(36)}`),
  ["github", "pat", filler(40)].join("_"),
  ["sk", "ant", filler(40)].join("-"),
  ["sk", "proj", filler(40)].join("-"),
  `AKIA${"A1".repeat(8)}`,
  `ASIA${"A1".repeat(8)}`,
  `AIza${filler(35)}`,
  `AQ.Ab8R${filler(20)}-_${filler(24)}`,
  `GOCSPX-${filler(13)}-_${filler(13)}`,
  `${filler(2)}~8Q~${filler(15)}.-_~${filler(15)}`,
  JWT,
  [`eyJ${filler(8)}-_${filler(8)}`, `${filler(8)}_-${filler(8)}`, "-_"].join("."),
  `ya29.${filler(30)}`,
  `ya29.c.${filler(8)}-_${filler(8)}.${filler(8)}`,
  [`eyJ${filler(20)}`, "", filler(16), filler(30), filler(16)].join("."),
  ["xoxb", filler(12), filler(24)].join("-"),
  ["xapp", "1", filler(11), filler(13), filler(40)].join("-"),
  `1//0${filler(40)}`,
];

test("redactSensitiveTokens replaces every token shape and leaves ordinary text", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  for (const token of TOKENS) {
    assert.equal(redactSensitiveTokens(`a ${token} b`), "a [REDACTED] b");
  }
  const value = filler(24);
  assert.equal(
    redactSensitiveTokens(`Bearer ${value}, bearer ${value}`),
    "Bearer [REDACTED], bearer [REDACTED]",
  );
  assert.equal(
    redactSensitiveTokens(`https://x-access-token:${value}@github.com/a/b`),
    "https://x-access-token:[REDACTED]@github.com/a/b",
  );
  const ordinary = "task-runner reads github_path in src/ask-user.ts and checks the bearer token";
  assert.equal(redactSensitiveTokens(ordinary), ordinary);
});

test("URL credentials lose the password and keep the user and host", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(12);
    assert.equal(
      redactSensitiveTokens(`proxy http://user:${value}@proxy.example:8080 up`),
      "proxy http://user:[REDACTED]@proxy.example:8080 up",
    );
    for (const [input, expected] of [
      [`redis://:${value}@cache:6379`, "redis://:[REDACTED]@cache:6379"],
      [`http://user:${value}@${value}@host/x`, "http://user:[REDACTED]@host/x"],
      [`mysql://u:a#b?c'd{e}[f]<g>^h|i\`${value}@db/x`, "mysql://u:[REDACTED]@db/x"],
      [`"https:\\/\\/user:${value}@host"`, '"https:\\/\\/user:[REDACTED]@host"'],
    ]) {
      assert.equal(redactSensitiveTokens(input), expected, input);
    }
    for (const ordinary of [
      "https://github.com/a/b",
      "ssh://git@github.com/a/b",
      "http://localhost:8080/x",
      "uses: docker://alpine:3.19@sha256:0123abcd",
      JSON.stringify({ url: "https://github.com/a", mail: "a@b.example" }),
      JSON.stringify({
        a: ["http://localhost:3000"],
        m: { e: "bot@example.com" },
      }),
      "https://example.com/x?next=a@b and https://example.com/x#y@z",
      "https://example.com:8080/x?next=a@b and https://example.com:8080/x#y@z",
      "http://localhost:8080?next=a@b and http://localhost:8080#x@y",
      "http://localhost:65535?next=a@b and http://localhost:65535/x@y",
      "http://127.0.0.1:3000/@scope/name and http://a.example:80?n=x@y",
    ]) {
      assert.equal(redactSensitiveTokens(ordinary), ordinary);
    }
  }
});

test("URL credentials are found in less common forms", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(12);
    for (const [prefix, secret, suffix] of [
      ["http://u:", `1?${value}`, "@host/x"],
      ["http://u:", `12345?a=${value}`, "@host/x"],
      ["http://u:", `12345#${value}`, "@host/x"],
      ["http://u:", `12345/${value}`, "@host/x"],
      ["http://localhost:", `123456?a=${value}`, "@host/x"],
      ["http://a.example:", `12?${value}`, "@host/x"],
      ["https://user:", `ab/${value}`, "@host/x"],
      ["https://user:", `/${value}/`, "@host/x"],
      ["postgres://user:", `a/b?c#${value}`, "@db/x"],
      ['"https:\\/\\/user:', `ab\\/${value}`, '@host"'],
      ["http://localhost:3000,https://u:", `a/${value}`, "@host/x"],
      ["http://u:", value, "@sha1:8080/x"],
      [`${"a".repeat(40)}://u:`, value, "@host/x"],
      ["https://u:", value, "@host/name@1.2.3"],
    ]) {
      assert.equal(
        redactSensitiveTokens(`${prefix}${secret}${suffix}`),
        `${prefix}[REDACTED]${suffix}`,
        prefix + secret + suffix,
      );
    }
  }
});

test("tokens are found in paths, after a joined prefix and next to a slash", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const hook = [`T${filler(8)}`, `B${filler(8)}`, filler(24)].join("/");
    const refresh = `1//0${filler(40)}`;
    const escaped = (text) => text.replaceAll("/", "\\/");
    for (const [input, expected] of [
      [`name-${JWT}`, "name-[REDACTED]"],
      [`a-b_${JWT} c`, "a-b_[REDACTED] c"],
      [`key=${refresh}&a=b`, "key=[REDACTED]&a=b"],
      [`a-${refresh}`, "a-[REDACTED]"],
      [`"${escaped(refresh)}"`, '"[REDACTED]"'],
      [JSON.stringify(`"${escaped(refresh)}"`), '"\\"[REDACTED]\\""'],
      [
        JSON.stringify(JSON.stringify(escaped(refresh))),
        JSON.stringify(JSON.stringify("[REDACTED]")),
      ],
      ...["hooks.slack.com", "hooks.slack-gov.com"].flatMap((host) =>
        ["services", "triggers", "workflows"].map((kind) => [
          `https://${host}/${kind}/${hook} up`,
          `https://${host}/${kind}/[REDACTED] up`,
        ]),
      ),
      [
        `"${escaped(`https://hooks.slack.com/services/${hook}`)}"`,
        `"${escaped("https://hooks.slack.com/services/")}[REDACTED]"`,
      ],
    ]) {
      assert.equal(redactSensitiveTokens(input), expected, input);
    }
    for (const ordinary of [
      `src/1//${filler(24)}`,
      `v1//${filler(24)}`,
      "https://hooks.slack.com/services/ is the base",
      `name-eyJ${filler(20)}.${filler(8)}`,
    ]) {
      assert.equal(redactSensitiveTokens(ordinary), ordinary);
    }
  }
});

test("a token beside or inside a credential URL leaves the URL rule working", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(12);
    for (const before of [
      "https://hooks.slack.com/services/T1/B1/",
      `1//${filler(20)}`,
      `xapp-${filler(10)}`,
      `x-eyJ${filler(8)}.b.`,
      `ya29.${filler(16)}`,
    ]) {
      const output = redactSensitiveTokens(`${before}https://user:${value}@host/x`);
      assert.ok(output.endsWith("://user:[REDACTED]@host/x"), output);
    }
    for (const user of [`xapp-1-${filler(12)}`, `n-${JWT}`, `xoxb-${filler(12)}`]) {
      assert.match(
        redactSensitiveTokens(`https://${user}:${value}@host/x`),
        /^https:\/\/(?:n-)?\[REDACTED\]:\[REDACTED\]@host\/x$/u,
      );
    }
    const twice = `eyJ${filler(10)}-eyJ${filler(10)}.${filler(10)}.${filler(10)}`;
    assert.equal(redactSensitiveTokens(twice), "[REDACTED]");
    assert.equal(redactSensitiveTokens(`\\n${twice}`), "\\n[REDACTED]");
  }
});

test("long runs without a match stay fast", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    for (const input of [
      "a.".repeat(100000),
      "eyJ-".repeat(50000),
      `a://u:${"p@sha1:0123ab".repeat(40000)}`,
      `a://u:${"p/".repeat(100000)}`,
      `a://${"a.".repeat(100000)}`,
      "a://u:x/".repeat(50000),
      `${`-eyJ${filler(8)}`.repeat(20000)}.${filler(200000)}`,
      "1//".repeat(100000),
      " ".repeat(200000),
      `Bearer${" ".repeat(200000)}`,
      "a://.:1?".repeat(50000),
      "\u200b".repeat(200000),
      "a\u2014\ufe0f".repeat(66000),
      "\\".repeat(200000),
      `${"\\u200b".repeat(33000)}<!--`,
      "a://localhost:1?".repeat(25000),
    ]) {
      const before = process.threadCpuUsage();
      assert.equal(redactSensitiveTokens(input), input);
      const { user, system } = process.threadCpuUsage(before);
      const cpuMs = (user + system) / 1000;
      assert.ok(cpuMs < 1000, `${input.slice(0, 8)} took ${cpuMs} ms of CPU time`);
    }
  }
});

test("each rule holds at its length limit and stays on one line", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  const cases = [
    [`Bearer ${filler(8)}`, "Bearer [REDACTED]"],
    [`Bearer ${filler(7)}`, null],
    [`bearer ${filler(16)}`, "bearer [REDACTED]"],
    [`bearer ${filler(15)}`, null],
    [`bearer ${filler(6)}%${filler(4)}\\/${filler(4)}`, "bearer [REDACTED]"],
    [`ghp_${filler(8)}`, "[REDACTED]"],
    [`ghp_${filler(7)}`, null],
    [`sk-${filler(12)}`, "[REDACTED]"],
    [`sk-${filler(11)}`, null],
    [`Bearer\n${filler(20)}`, null],
    [`Bearer\u00a0${filler(16)}`, "Bearer\u00a0[REDACTED]"],
    [`Bearer\r${filler(16)}`, "Bearer\r[REDACTED]"],
    [`AIza${filler(30)}`, "[REDACTED]"],
    [`AIza${filler(29)}`, null],
    [`AQ.${filler(40)}`, "[REDACTED]"],
    [`AQ.${filler(39)}`, null],
    [`GOCSPX-${filler(28)}`, "[REDACTED]"],
    [`GOCSPX-${filler(27)}`, null],
    [`Ab18Q~${filler(31)}`, "[REDACTED]"],
    [`Ab18Q~${filler(30)}`, null],
    [`FAQ.${filler(40)}`, null],
    [`ASIA${"A1".repeat(7)}`, null],
    [[`eyJ${filler(8)}`, filler(8), ""].join("."), "[REDACTED]"],
    [[`eyJ${filler(7)}`, filler(8), ""].join("."), null],
    [[`eyJ${filler(8)}`, "", ""].join("."), "[REDACTED]"],
    [`ya29.${filler(16)}`, "[REDACTED]"],
    [`ya29.${filler(15)}`, null],
    [`xoxp-${filler(10)}`, "[REDACTED]"],
    [`xoxp-${filler(9)}`, null],
    [`xoxc-${filler(10)}`, "[REDACTED]"],
    [`xoxc-${filler(9)}`, null],
    [`xoxd-${filler(10)}`, "[REDACTED]"],
    [`xoxd-${filler(9)}`, null],
    [`xoxd-${filler(4)}%2B${filler(4)}+/${filler(4)}\\/b%3D==`, "[REDACTED]"],
    [`xapp-${filler(10)}`, "[REDACTED]"],
    [`xapp-${filler(9)}`, null],
    [`xwfp-${filler(10)}`, "[REDACTED]"],
    [`xwfp-${filler(9)}`, null],
    [`xoxe.xoxp-1-${filler(20)}`, "xoxe.[REDACTED]"],
    [`n-eyJ${filler(8)}.b.`, "n-[REDACTED]"],
    [`n-eyJ${filler(7)}.b.`, null],
    [`1//${filler(20)}`, "[REDACTED]"],
    [`1//${filler(19)}`, null],
    [`hooks.slack.com/services/${filler(8)}`, "hooks.slack.com/services/[REDACTED]"],
    [`hooks.slack.com/services/${filler(7)}`, null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactSensitiveTokens(input), expected ?? input, input);
  }
});

test("a Bearer value is redacted after another Bearer value", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  const [first, second] = [filler(20), `Zz9${filler(5)}`];
  for (const joint of ["/", "\\/", "%", "=", "+", ".", "-", "_", "~"]) {
    for (const scheme of ["Bearer", "bearer", "BEARER", "bEaReR"]) {
      for (const space of [" ", "\u00a0", "\t", "\n", "\u0085", "\\t", "\\n"]) {
        const next = `${joint}${scheme}${space}${second}`;
        assert.equal(
          redactSensitiveTokens(`a bearer ${first}${next}${next} b`),
          `a bearer [REDACTED]${scheme}${space}[REDACTED]${scheme}${space}[REDACTED] b`,
        );
      }
    }
  }
  for (const [input, expected] of [
    [`Bearer ${first}/Bearer is absent`, "Bearer [REDACTED]Bearer is absent"],
    [`Bearer ${first}/x-access-token:${second} b`, "Bearer [REDACTED]:[REDACTED] b"],
    [
      `x-access-token:ab/Bearer ${first}/x-access-token:${second} b`,
      "x-access-token:[REDACTED]Bearer [REDACTED]:[REDACTED] b",
    ],
    [`Bearer ${first}.Bearer\nnext line`, "Bearer [REDACTED]Bearer\nnext line"],
  ]) {
    assert.equal(redactSensitiveTokens(input), expected, input);
  }
});

const APP_JWT = [`eyJ${filler(33)}`, "Pq7".repeat(43), "Zx9".repeat(114)];
const APP_TOKEN = `ghs_1234567_${APP_JWT.join(".")}`;
const APP_TOKEN_FORMS = {
  bare: [`a ${APP_TOKEN} b`, "a [REDACTED] b"],
  "after GH_TOKEN=": [`GH_TOKEN=${APP_TOKEN} b`, "GH_TOKEN=[REDACTED] b"],
  "in JSON": [
    JSON.stringify({ token: APP_TOKEN, id: 1 }),
    JSON.stringify({ token: "[REDACTED]", id: 1 }),
  ],
  "after Authorization: token": [
    `Authorization: token ${APP_TOKEN}\nAccept: x`,
    "Authorization: token [REDACTED]\nAccept: x",
  ],
  "after Bearer": [`Bearer ${APP_TOKEN} b`, "Bearer [REDACTED] b"],
  "in a query string": [
    `https://host.example/x?token=${APP_TOKEN}&page=1`,
    "https://host.example/x?token=[REDACTED]&page=1",
  ],
  "in an x-access-token URL": [
    `https://x-access-token:${APP_TOKEN}@github.com/a/b`,
    "https://x-access-token:[REDACTED]@github.com/a/b",
  ],
  "cut in the payload": [`a ${APP_TOKEN.slice(0, 120)}`, "a [REDACTED]"],
  "cut in the signature": [`a ${APP_TOKEN.slice(0, 300)}`, "a [REDACTED]"],
  "with a JWT directly after the prefix": [`a ghs_${APP_JWT.join(".")} b`, "a [REDACTED] b"],
};
for (const [form, [input, expected]] of Object.entries(APP_TOKEN_FORMS)) {
  test(`a GitHub App token is redacted whole ${form}`, async () => {
    const { redactSensitiveTokens } = await load(COPIES[0]);
    const output = redactSensitiveTokens(input);
    assert.equal(output, expected);
    assert.doesNotMatch(output, /Pq7|Zx9/u);
  });
}

test("the GitHub App token rule keeps short tokens hidden and ordinary text whole", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  assert.equal(APP_TOKEN.length, 521);
  for (const length of [8, 36]) {
    assert.equal(redactSensitiveTokens(`a ghs_${filler(length)} b`), "a [REDACTED] b");
  }
  for (const ordinary of [
    "ghs_docs.and.more",
    `checkout of ${"0123abcd".repeat(5)}`,
    `image@sha256:${"0123abcd".repeat(8)}`,
    "https://github.com/a/b/actions/runs/12345678901/job/98765432109",
  ]) {
    assert.equal(redactSensitiveTokens(ordinary), ordinary);
  }
});

const TAIL = "ZZtail".repeat(6);
const JOINABLE = [
  `ghp_${TAIL}`,
  `ghs_1234567_eyJ${TAIL}.${TAIL}.${TAIL}`,
  `github_pat_${TAIL}`,
  `sk-${TAIL}`,
  `AIza${TAIL}`,
  `eyJ${TAIL}.${TAIL}.${TAIL}`,
  `ya29.${TAIL}`,
  `xoxb-${TAIL}`,
  `xoxc-${TAIL}`,
  `xwfp-${TAIL}`,
  `xoxd-${TAIL}%2B${TAIL}`,
  `hooks.slack.com/services/${TAIL}+${TAIL}`,
  `1//0${TAIL}_${TAIL}`,
  `GOCSPX-${TAIL}`,
  `AQ.${TAIL}_${TAIL}`,
  `abc8Q~${TAIL}`,
  `Bearer ${TAIL}`,
  `x-access-token:${TAIL}`,
];
const FORMS = [
  (text) => text,
  (text) => text.replaceAll("/", "\\/"),
  (text) => JSON.stringify(text.replaceAll("/", "\\/")),
];

test("each of two joined tokens is redacted", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  const unanchored = /^(?:xoxd-|hooks|1\/\/)/u;
  for (const first of JOINABLE) {
    for (const second of JOINABLE) {
      const joints = ["-", ".", "%", "=", "+"];
      const inside = unanchored.test(second) ? ["", "a", "Zz9"] : [];
      for (const joint of [...joints, ...inside]) {
        for (const form of FORMS) {
          const output = redactSensitiveTokens(form(first + joint + second));
          assert.doesNotMatch(output, /tail/u, first + joint + second);
        }
      }
    }
  }
});

test("overlapping matches become one replacement", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  const jwt = `eyJ${filler(8)}.${filler(8)}.${filler(8)}`;
  const pat = `ghp_${filler(36)}`;
  for (const [input, expected] of [
    [`sk-${filler(8)}-${jwt}`, "[REDACTED]"],
    [`sk-${filler(12)}-${pat}-${filler(20)}`, "[REDACTED]"],
    [`AIza${filler(30)}-${pat}-${filler(20)}`, "[REDACTED]"],
    [`ghs_12345_${jwt}`, "[REDACTED]"],
    [`eyJ${filler(12)}-${pat}.${filler(8)}.${filler(8)}`, "[REDACTED]"],
    [`xoxb-${filler(3)}-ghs_${filler(36)}`, "[REDACTED]"],
    [`1//0${filler(12)}-xoxd-${filler(20)}`, "[REDACTED]"],
    [`ya29.${filler(20)}.hooks.slack${filler(6)}`, "[REDACTED]"],
    [`https://a-1//0${filler(24)}:pw@host/x`, "https://a-[REDACTED]:[REDACTED]@host/x"],
    [`${pat}_://u:${filler(12)}@host/x`, "[REDACTED]://u:[REDACTED]@host/x"],
    [`x-access-token:${pat}_://u:p'${filler(12)}@host/x`, "x-access-token:[REDACTED]@host/x"],
    [`word_xoxd-${filler(12)}%2B${filler(12)}`, "word_[REDACTED]"],
    ...["%", "+", "=", "/", "\\", "\\n"].map((end) => [
      `ghs_${filler(36)}-xoxd-${filler(6)}${end}`,
      `[REDACTED]${end}`,
    ]),
  ]) {
    assert.equal(redactSensitiveTokens(`a ${input} b`), `a ${expected} b`);
  }
});

test("an x-access-token value continues after an escaped slash", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  for (const slash of ["/", "\\/", "\\\\/"]) {
    const value = [filler(4), filler(12), filler(12)].join(slash);
    assert.equal(
      redactSensitiveTokens(`a x-access-token:${value} b`),
      "a x-access-token:[REDACTED] b",
    );
  }
});

test("rules match after a JSON escape and inside quoted values", async () => {
  const { redactSensitiveTokens } = await load(COPIES[0]);
  const value = filler(24);
  for (const token of [...TOKENS, `Bearer ${value}`]) {
    for (const jsonEscape of ["\n", "\t", "\u0001"]) {
      const json = JSON.stringify({ a: `x${jsonEscape}${token}` });
      const { a } = JSON.parse(redactSensitiveTokens(json));
      assert.equal(a.replace(token, ""), a, json);
      assert.ok(a.endsWith("[REDACTED]"), json);
    }
  }
  for (const quote of ['"', "'"]) {
    const text = `x-access-token:${quote}${value}${quote}`;
    const expected = `x-access-token:${quote}[REDACTED]${quote}`;
    assert.equal(redactSensitiveTokens(text), expected);
    const json = redactSensitiveTokens(JSON.stringify(text));
    assert.equal(JSON.parse(json), expected);
  }
});

test("a prefix at the end of a JSON string keeps the JSON valid", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const prefix = "x-access-token:";
    for (const value of [
      { a: `see ${prefix}`, b: "c" },
      { a: [`see ${prefix}`, "c"] },
      { [prefix]: "c" },
    ]) {
      for (const json of [JSON.stringify(value), JSON.stringify(value, null, 2)]) {
        assert.deepEqual(JSON.parse(redactSensitiveTokens(json)), value, json);
      }
    }
  }
});

test("value rule covers raw line breaks, NBSP, spaced quotes and double-encoded leads", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(24);
    for (const lead of ["\r", "\n", "\r\n", "\u00a0", '" ', '"  ', "' ", '"\t', '" "']) {
      const out = redactSensitiveTokens(`x-access-token:${lead}${value}`);
      assert.ok(!out.includes(value), JSON.stringify(out));
    }
    for (const lead of ['"', '"'.repeat(3), "'"]) {
      const json = JSON.stringify(JSON.stringify({ a: `x-access-token:${lead}${value}` }));
      const out = redactSensitiveTokens(json);
      assert.ok(!out.includes(value), out);
      assert.ok(!JSON.parse(JSON.parse(out)).a.includes(value), out);
    }
    const ndjson = '"x-access-token:"\n123\n"x-access-token:" \n"next"';
    assert.equal(redactSensitiveTokens(ndjson), ndjson);
    const mixed = 'log x-access-token:\n{"a":1}\nlog x-access-token:\r\n[1,2]';
    assert.equal(redactSensitiveTokens(mixed), mixed);
  }
});

test("value rule covers deeper-encoded quotes, unicode-escaped quotes and encoded line breaks", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(24);
    for (const lead of [
      `${bs(7)}"`,
      `${bs(7)}'`,
      `${bs(1)}u0022`,
      `${bs(2)}u0022`,
      `${bs(1)}u0027`,
      `${bs(2)}n`,
      `${bs(2)}t`,
      `${bs(2)}r`,
      `${bs(4)}n`,
      `${bs(4)}t`,
      `${bs(4)}r`,
      `${bs(4)}u0022`,
      `${bs(6)}u0022`,
      `${bs(7)}u0022`,
      `${bs(7)}u0027`,
      `${bs(5)}u0022`,
      `${bs(6)}u0027`,
      `"${bs(1)}n`,
      `"${bs(1)}t`,
      `"${bs(1)}r`,
      `${bs(1)}"${bs(2)}n`,
      `${bs(3)}"${bs(4)}n`,
      `${bs(1)}b`,
      `${bs(1)}f`,
      `${bs(2)}b`,
      `${bs(4)}f`,
      `${bs(1)}u0000`,
      `${bs(1)}u000b`,
      `${bs(2)}u001f`,
      `${bs(4)}u001B`,
      `"${bs(1)}b`,
      `"${bs(1)}u0001`,
      `${bs(1)}"${bs(2)}f`,
    ]) {
      assert.equal(
        redactSensitiveTokens(`x-access-token:${lead}${value}`),
        `x-access-token:${lead}[REDACTED]`,
      );
    }
    const third = (a) => JSON.stringify(JSON.stringify(JSON.stringify({ a })));
    for (const lead of ['"', "\n", "\t", '"\n', "\b", "\f", "\u000b"]) {
      assert.equal(
        redactSensitiveTokens(third(`x-access-token:${lead}${value}`)),
        third(`x-access-token:${lead}[REDACTED]`),
        JSON.stringify(lead),
      );
    }
  }
});

test("value rule does not take a second prefix as the value of the first", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(24);
    for (const lead of ["\n", `${bs(2)}n`, `${bs(1)}u0022`, '"']) {
      assert.equal(
        redactSensitiveTokens(`x-access-token:${lead}x-access-token:"${value}"`),
        `x-access-token:${lead}x-access-token:"[REDACTED]"`,
      );
    }
    const twice = (a) => JSON.stringify(JSON.stringify({ a }));
    assert.equal(
      redactSensitiveTokens(twice(`x-access-token:\nx-access-token:"${value}"`)),
      twice('x-access-token:\nx-access-token:"[REDACTED]"'),
    );
  }
});

test("value rule stops a value at a prefix it runs into", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(24);
    assert.equal(
      redactSensitiveTokens(`x-access-token:abcx-access-token:"${value}`),
      'x-access-token:[REDACTED]x-access-token:"[REDACTED]',
    );
    assert.equal(
      redactSensitiveTokens(`x-access-token:\\"abcx-access-token:\\"${value}`),
      'x-access-token:\\"[REDACTED]x-access-token:\\"[REDACTED]',
    );
  }
});

test("value rule redacts the word after an encoded quote and line break", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    assert.equal(
      redactSensitiveTokens(JSON.stringify('echo "x-access-token:"\necho done')),
      '"echo \\"x-access-token:\\"\\n[REDACTED] done"',
    );
  }
});

test("value rule redacts the word after an escaped control character", async () => {
  const doc = {
    control: "x-access-token:\u0001next x-access-token:\bnext x-access-token:\fnext",
  };
  const redacted = {
    control:
      "x-access-token:\u0001[REDACTED] x-access-token:\b[REDACTED] x-access-token:\f[REDACTED]",
  };
  const levels = [
    (d) => JSON.stringify(d),
    (d) => JSON.stringify(JSON.stringify(d)),
    (d) => JSON.stringify(JSON.stringify(JSON.stringify(d))),
  ];
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    for (const encode of levels) {
      assert.equal(redactSensitiveTokens(encode(doc)), encode(redacted));
    }
  }
});

test("value rules cover spaced, empty-quoted, quoted-@ and escaped-space forms", async () => {
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    const value = filler(24);
    for (const lead of [" ", "  ", '""', "''", '"@', '"""', "'''", `"'"'`]) {
      const out = redactSensitiveTokens(`x-access-token:${lead}${value}`);
      assert.ok(!out.includes(value), out);
    }
    const empty = "https://x-access-token:@github.com/o/r";
    assert.equal(redactSensitiveTokens(empty), empty);
    for (const [prefix, secret] of [
      ["x-access-token:\t", value],
      ["x-access-token:\n", value],
      ["x-access-token:\r", value],
      ["Bearer\t", filler(10)],
      ["bearer\t", filler(24)],
      ["bearer\r", filler(24)],
    ]) {
      const json = JSON.stringify({ a: `${prefix}${secret}` });
      const { a } = JSON.parse(redactSensitiveTokens(json));
      assert.ok(!a.includes(secret), a);
    }
  }
});

test("ordinary escaped text comes out unchanged", async () => {
  const doc = {
    quote: 'she said "hi" and left',
    tab: "name\tvalue\tunit",
    path: "C:\\temp\\new\\file.txt",
    lines: "first line\nsecond line\r\nthird",
    scheme: "Bearer\nauthentication uses this scheme name",
    middleware: "bearer\nAuthenticationMiddleware is registered first",
    pascal: "BearerAuthenticationHandler and bearerTokenValidator",
    control: "a\u0001b c\bd e\ff g\u001fh",
    unicodeEscape:
      'x-access-token:\\u0041next x-access-token:\\u00e9next x-access-token:\\u2028next x-access-token:\\u0020next x-access-token:\\u0030next x-access-token:"\\u0030next',
    formFeed:
      "Bearer\fauthentication Bearer\bauthentication Bearer\rauthentication Bearer\u0001authentication",
    backspace:
      "bearer\bAuthenticationMiddleware bearer\fAuthenticationMiddleware bearer\u0001AuthenticationMiddleware",
    boundary: "task-management-system-overview xBearer abcdefghijklmnopqrst",
    url: "https://x-access-token:@github.com/o/r",
    unicode: "na\u00efve \u2028 \u0001",
  };
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    for (const json of [
      JSON.stringify(doc),
      JSON.stringify(doc, null, 2),
      JSON.stringify(JSON.stringify(doc)),
      JSON.stringify(JSON.stringify(JSON.stringify(doc))),
    ]) {
      assert.equal(redactSensitiveTokens(json), json);
    }
  }
});

test("ordinary raw text comes out unchanged", async () => {
  const raw = [
    'she said "hi" and left',
    "path C:\\temp\\new\\file.txt",
    "Bearer\nAuthenticationMiddleware is registered first",
    "bearer\r\nAuthenticationMiddleware is registered first",
    "BearerAuthenticationHandler and bearerTokenValidator",
    "task-management-system-overview xBearer abcdefghijklmnopqrst",
    "https://x-access-token:@github.com/o/r",
  ].join("\n");
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    assert.equal(redactSensitiveTokens(raw), raw);
  }
});

test("redacted JSON still parses (seeded fuzz)", async () => {
  const pieces = [
    "x-access-token:",
    "X-Access-Token:",
    "Bearer",
    "bearer",
    " ",
    "\t",
    "\n",
    "\r",
    "\u00a0",
    '"',
    '" ',
    "'",
    "\\",
    '\\"',
    "\\\\n",
    "\\u0022",
    "@",
    ",",
    "}",
    "]",
    ":",
    "{",
    "[",
    "\u00e9",
    "\u2028",
    "\u200b",
    "\u2014",
    "\0",
    "\ud83d",
    "<!--",
    "-->",
    `xoxd-${filler(24)}=`,
    filler(20),
    `ghp_${filler(36)}`,
    ["sk", "ant", filler(20)].join("-"),
    "https://u:",
    "/",
    "\\/",
    "-eyJ",
    `${filler(9)}.`,
    "1//",
    "hooks.slack.com/services/",
  ];
  let seed = 0x2f6e2b1;
  const next = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 16) % n;
  };
  const text = () =>
    Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("");
  for (const file of COPIES) {
    const { redactSensitiveTokens } = await load(file);
    for (let i = 0; i < 3000; i += 1) {
      const doc = { [text()]: text(), list: [text(), { [text()]: text() }] };
      for (const [json, depth] of [
        [JSON.stringify(doc), 1],
        [JSON.stringify(doc, null, 2), 1],
        [`${JSON.stringify(doc)}\n${JSON.stringify([text()])}`, 1],
        [JSON.stringify(JSON.stringify(doc)), 2],
        [JSON.stringify(JSON.stringify(doc, null, 2)), 2],
        [JSON.stringify(JSON.stringify(JSON.stringify(doc))), 3],
      ]) {
        const out = redactSensitiveTokens(json);
        for (const line of json.includes("\n  ") ? [out] : out.split("\n")) {
          assert.doesNotThrow(() => {
            let decoded = line;
            for (let level = 0; level < depth; level += 1) {
              decoded = JSON.parse(decoded);
            }
          }, out);
        }
      }
    }
  }
});

test("published findings are redacted before they are cut", async () => {
  for (const file of SUMMARIES) {
    const { summarizeFindings } = await load(file);
    for (const token of TOKENS) {
      const [plain] = summarizeFindings([], [{ path: token, message: token, suggestion: token }]);
      assert.deepEqual(
        [plain.path, plain.message, plain.action],
        ["[REDACTED]", "[REDACTED]", "[REDACTED]"],
      );
      const atLimit = (limit) => `${"x ".repeat(limit / 2 - 8)}${token}`;
      const [cut] = summarizeFindings(
        [],
        [
          {
            path: atLimit(256),
            message: atLimit(600),
            suggestion: atLimit(600),
          },
        ],
      );
      for (const text of [cut.path, cut.message, cut.action]) {
        assert.ok(!text.includes(token.slice(0, 8)), `${file}: ${text.slice(-30)}`);
      }
    }
  }
});

test("unblock prompts redact review context before it is cut", async () => {
  const automation = await load(
    "packages/automation-core/src/capabilities/pull-request-unblocking/index.ts",
  );
  const { parseGitHubPrSnapshot } = await load(
    "packages/automation-core/src/shared/code-hosting/index.ts",
  );
  const snapshot = parseGitHubPrSnapshot({
    number: 1,
    headSha: "112233445566",
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    unresolvedThreads: [],
  });
  for (const token of TOKENS) {
    for (const text of [token, `${"x ".repeat(102)}${token}`]) {
      const prompt = automation.buildUnblockPrompt({
        snapshot,
        targetMode: "fix-checks",
        failingChecks: [],
        unresolvedThreadNotes: [text],
      }).promptText;
      assert.ok(prompt.includes("[REDACTED]"), prompt);
      assert.ok(!prompt.includes(token.slice(0, 8)), prompt);
    }
  }
});

test("adapter output scrubbing applies the shared rules", async () => {
  const { scrubCredentials } = await load(
    "packages/automation-core/src/shared/agent-execution/security.ts",
  );
  for (const token of TOKENS) {
    assert.equal(scrubCredentials(`a ${token} b`, undefined), "a [REDACTED] b");
  }
  const value = filler(24);
  assert.equal(scrubCredentials(`Bearer ${value}`, undefined), "Bearer [REDACTED]");
  assert.equal(
    scrubCredentials(`https://x-access-token:${value}@github.com/a/b`, undefined),
    "https://x-access-token:[REDACTED]@github.com/a/b",
  );
  const line = JSON.stringify({ a: `x-access-token:${value}`, b: "c\\d" });
  assert.deepEqual(JSON.parse(scrubCredentials(line, undefined)), {
    a: "x-access-token:[REDACTED]",
    b: "c\\d",
  });
  const pretty = JSON.stringify({ a: `see x-access-token:${value}\n` }, null, 2);
  assert.deepEqual(JSON.parse(scrubCredentials(pretty, undefined)), {
    a: "see x-access-token:[REDACTED]\n",
  });
});

test("the automation job log is redacted with the same rules", async () => {
  const { elideCiLog } = await load("packages/automation-core/src/shared/runtime/log-elision.ts");
  for (const token of TOKENS) {
    const { text } = elideCiLog(`##[error]failed with ${token}`);
    assert.equal(text, "##[error]failed with [REDACTED]");
  }
});
