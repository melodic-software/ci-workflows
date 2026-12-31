"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const workflowsDir = path.join(__dirname, "..", "workflows");
const isolationDir = path.join(__dirname, "..", "actions", "install-subprocess-isolation");
const WEB_TOOLS = ["WebFetch", "WebSearch"];

const toolLists = fs
  .readdirSync(workflowsDir)
  .filter((file) => /\.ya?ml$/u.test(file))
  .flatMap((file) =>
    Object.entries(
      parseWorkflow(fs.readFileSync(path.join(workflowsDir, file), "utf8")).jobs ?? {},
    ).flatMap(([job, { with: options = {} }]) =>
      [
        ...String(options["options-json"] ?? "").matchAll(
          /"(?<option>tools|allowed-tools|disallowed-tools)":"(?<list>[^"]*)"/gu,
        ),
      ].map(({ groups }) => ({
        where: `${file} ${job}`,
        option: groups.option,
        tools: groups.list.split(/\\n|\n/u),
      })),
    ),
  );

test("every agent with its own tool list loads the web tools, and none skips the check of each request", () => {
  const loaded = toolLists.filter(({ option }) => option === "tools");
  const ownLists = new Set(toolLists.map(({ where }) => where));
  assert.deepEqual(new Set(loaded.map(({ where }) => where)), ownLists);
  assert.ok(ownLists.size >= 7, [...ownLists].join(", "));
  for (const { where, option, tools } of toolLists) {
    const named = WEB_TOOLS.filter((tool) => tools.includes(tool));
    assert.deepEqual(named, option === "tools" ? WEB_TOOLS : [], `${where} ${option}`);
  }
});

function blockPrivateAddresses(iptables) {
  const bin = makeTemporaryDirectory("private-addresses-");
  const log = path.join(bin, "log");
  for (const tool of ["iptables", "ip6tables"]) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/bash\necho "$*" >>"$FAKE_LOG"\n${iptables}\n`, {
      mode: 0o755,
    });
  }
  const resolvers = path.join(bin, "resolv.conf");
  fs.writeFileSync(
    resolvers,
    "# nameserver 10.9.9.9\nnameserver 10.0.0.53\nnameserver fe80::53%eth0\nsearch example.com\n",
  );
  const { status } = spawnSync(
    "bash",
    [path.join(isolationDir, "block-private-addresses.sh"), "1001", resolvers],
    {
      env: { PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log },
    },
  );
  return { status, rules: fs.readFileSync(log, "utf8").trim().split("\n") };
}

test("the runner user is refused every private, link-local and cloud host address, except for DNS", () => {
  const { status, rules } = blockPrivateAddresses("exit 0");
  assert.equal(status, 0);
  const allowed = rules.splice(8);
  assert.deepEqual(
    allowed,
    ["10.0.0.53", "fe80::53"].flatMap((server) =>
      ["udp", "tcp"].map(
        (protocol) =>
          `-I OUTPUT -m owner --uid-owner 1001 -d ${server} -p ${protocol} --dport 53 -j ACCEPT`,
      ),
    ),
  );
  const blocked = rules.map((rule) => {
    assert.match(rule, /^-I OUTPUT ! -o lo -m owner --uid-owner 1001 -d \S+ -j REJECT$/u);
    return rule.split(" ").at(-3);
  });
  assert.deepEqual(blocked, [
    "10.0.0.0/8",
    "100.64.0.0/10",
    "168.63.129.16/32",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "fc00::/7",
    "fe80::/10",
  ]);
});

test("a rule that cannot be set fails the block, and the block fails the install on every runner", () => {
  assert.notEqual(blockPrivateAddresses("exit 4").status, 0);
  const bin = makeTemporaryDirectory("isolation-without-firewall-");
  fs.writeFileSync(path.join(bin, "sudo"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  for (const hosting of ["github-hosted", "self-hosted"]) {
    const { status, stdout } = spawnSync("bash", [path.join(isolationDir, "install.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        INSTALL_BWRAP: "false",
        REMOVE_SUDO: "true",
        RUNNER_HOSTING: hosting,
      },
    });
    assert.equal(status, 1, hosting);
    assert.match(stdout, /cannot block the runner's private network/u, hosting);
  }
});
