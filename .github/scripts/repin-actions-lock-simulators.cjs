"use strict";

const fs = require("node:fs");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = ".github/workflows";
const LOCK_PATH = `${WORKFLOWS}/actions.lock`;

/** Writes a program that runs one of the simulators below in place of the real tool. */
function writeProgram(file, simulator) {
  const load = `require(${JSON.stringify(__filename)})`;
  fs.writeFileSync(file, `#!${process.execPath}\n${load}.${simulator.name}();\n`, { mode: 0o755 });
}

function renderLock({ workflows, dependencies }) {
  const lines = ["version: 'v0.0.3'", "workflows:"];
  for (const [file, keys] of Object.entries(workflows)) {
    lines.push(`    '${file}':`, ...keys.map((key) => `        - '${key}'`));
  }
  lines.push("dependencies:");
  const sorted = Object.keys(dependencies).sort((a, b) => (a < b ? -1 : 1));
  for (const key of sorted) {
    const { commit, uses = [] } = dependencies[key];
    lines.push(
      `    '${key}':`,
      `        ref: '${key.split("@")[1]}'`,
      `        commit: 'sha1-${commit}'`,
      "        repo_id: 7",
    );
    if (uses.length > 0) {
      lines.push("        uses:", ...uses.map((use) => `            - '${use}'`));
    }
  }
  return `${lines.join("\n")}\n`;
}

function readUpstream({ upstream, upstreamFromFirstReadOf = {} }, calls) {
  const later = Object.entries(upstreamFromFirstReadOf)
    .filter(([workflow]) => calls.some((call) => call.includes(workflow)))
    .map(([, changes]) => changes);
  return Object.assign({ ...upstream }, ...later);
}

function readDependencies(lock) {
  return Object.fromEntries(
    Object.entries(lock.dependencies ?? {}).map(([key, { commit, uses }]) => [
      key,
      { commit: commit.slice(5), uses },
    ]),
  );
}

function listScanned(args) {
  const paths = args.filter((arg) => !arg.startsWith("--"));
  if (paths.length > 0) return paths;
  return fs
    .readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => `${WORKFLOWS}/${name}`);
}

function readUses(file, nestedUses) {
  const lines = fs
    .readFileSync(file, "utf8")
    .matchAll(/^\s*(?:- )?uses:\s+(([^/\s]+\/[^/@\s]+)[^@\s]*)@(\S+)/gmu);
  return [...lines].map(([, action, repo, ref]) => ({
    key: `${repo}@${ref}`,
    nested: nestedUses[action] ?? [],
  }));
}

function readState() {
  const simulation = JSON.parse(process.env.SIMULATION);
  const args = process.argv.slice(2);
  fs.appendFileSync(simulation.log, `${args.join(" ")}\n`);
  const calls = fs.readFileSync(simulation.log, "utf8").trim().split("\n");
  const lock = parseWorkflow(fs.readFileSync(LOCK_PATH, "utf8"));
  const dependencies = readDependencies(lock);
  const uses = new Map(
    listScanned(args).map((file) => [file, readUses(file, simulation.nestedUses)]),
  );
  const reached = new Set([...uses.values()].flat().map(({ key }) => key));
  for (const key of reached) {
    for (const use of dependencies[key]?.uses ?? []) reached.add(use);
  }
  return {
    simulation,
    args,
    calls,
    lock,
    dependencies,
    uses,
    reached,
    upstream: readUpstream(simulation, calls),
  };
}

const error = (category, facts) => ({ category, severity: "error", ...facts });

function findProblems({ simulation, dependencies, reached }) {
  const { rewritten, incomplete = [] } = simulation;
  const isMissing = ({ dependency, required_by: requiredBy }) =>
    reached.has(requiredBy) && dependencies[requiredBy] && !dependencies[dependency];
  return [
    ...Object.entries(rewritten)
      .filter(([dependency]) => reached.has(dependency))
      .map(([dependency, category]) => error(category, { dependency })),
    ...incomplete
      .filter(isMissing)
      .map(({ dependency, required_by }) =>
        error("incomplete-lockfile", { dependency, required_by }),
      ),
  ];
}

function findMoved({ dependencies, reached, upstream }) {
  return [...reached]
    .filter(
      (key) =>
        dependencies[key] && upstream[key] && dependencies[key].commit !== upstream[key].commit,
    )
    .map((dependency) => ({ category: "ref-moved", severity: "warning", dependency }));
}

function verifyLocal({ lock, dependencies, uses, reached }) {
  const findings = [...uses].flatMap(([workflow, used]) => {
    const listed = lock.workflows[workflow] ?? [];
    const named = used.map(({ key }) => key);
    return [
      ...listed
        .filter((key) => !named.includes(key))
        .map((dependency) => error("stale", { workflow, dependency })),
      ...named
        .filter((key) => !listed.includes(key))
        .map((dependency) => error("not-pinned", { workflow, dependency })),
    ];
  });
  const isComplete = [...reached].every((key) => dependencies[key]);
  return { findings, status: isComplete && findings.length === 0 ? 0 : 1 };
}

function verify({ simulation, calls, dependencies, uses }) {
  const { failVerifyCall, failVerifyFinding = { category: "not-pinned" } } = simulation;
  const call = calls.filter((line) => line.startsWith("--verify")).length;
  if (call === failVerifyCall && !failVerifyFinding) return { status: 2 };
  const isMissing = [...uses.values()].flat().some(({ key }) => !dependencies[key]);
  if (call !== failVerifyCall && !isMissing) return { findings: [], status: 0 };
  const [workflow] = uses.keys();
  const findings = [failVerifyFinding].flat();
  return {
    findings: findings.map((finding) => ({ severity: "error", workflow, ...finding })),
    status: 1,
  };
}

function findUnrecorded({ dependencies }, { key, nested }) {
  const recorded = dependencies[key]?.uses ?? [];
  return nested.filter((use) => !recorded.includes(use));
}

function findConflict(state, workflow, use) {
  const { lock, dependencies, upstream } = state;
  const { key } = use;
  const recorded = dependencies[key];
  if (!recorded) return null;
  if ((lock.workflows[workflow] ?? []).includes(key)) {
    return findUnrecorded(state, use).length > 0
      ? { findings: [error("incomplete-lockfile", { dependency: key })], status: 1 }
      : null;
  }
  const isPinnedElsewhere = Object.values(lock.workflows).flat().includes(key);
  if (!isPinnedElsewhere || recorded.commit === upstream[key].commit) return null;
  return {
    findings: [error("not-pinned", { workflow, dependency: key })],
    message: `conflicting planned target ${key}\n`,
    status: 2,
  };
}

const byText = (a, b) => (a < b ? -1 : 1);

function keepDependencies(state, workflows) {
  const { simulation, args, lock, dependencies, upstream } = state;
  const discovered = [...state.uses].flatMap(([workflow, used]) =>
    used.filter(({ key }) => !(lock.workflows[workflow] ?? []).includes(key)),
  );
  const kept = {};
  const keep = (key) => {
    if (kept[key]) return;
    const isLive = args.includes("--relock") || key === simulation.driftOn;
    const entry = isLive ? upstream[key] : (dependencies[key] ?? upstream[key]);
    const found = discovered
      .filter((use) => use.key === key)
      .flatMap((use) => findUnrecorded(state, use));
    const uses = [...new Set([...(entry.uses ?? []), ...found])];
    kept[key] = { ...entry, uses };
    for (const use of uses) keep(use);
  };
  for (const key of Object.values(workflows).flat()) keep(key);
  return kept;
}

function relock(state) {
  const { lock, uses } = state;
  for (const [workflow, used] of uses) {
    const conflict = used.map((use) => findConflict(state, workflow, use)).find(Boolean);
    if (conflict) return conflict;
  }
  const pinned = [...uses].map(([workflow, used]) => [
    workflow,
    [...new Set(used.map(({ key }) => key))].sort(byText),
  ]);
  const workflows = Object.fromEntries(
    Object.entries({ ...lock.workflows, ...Object.fromEntries(pinned) }).sort(([a], [b]) =>
      byText(a, b),
    ),
  );
  const dependencies = keepDependencies(state, workflows);
  fs.writeFileSync(`${LOCK_PATH}.tmp`, renderLock({ workflows, dependencies }));
  fs.renameSync(`${LOCK_PATH}.tmp`, LOCK_PATH);
  return { findings: [], status: 0 };
}

function runLockCommand(state) {
  if (state.args.includes("--verify-local")) return verifyLocal(state);
  const findings = findProblems(state);
  if (findings.length > 0) return { findings, status: 1 };
  return state.args.includes("--verify") ? verify(state) : relock(state);
}

function simulateGhActionsLock() {
  const state = readState();
  const { findings, message = "", status } = runLockCommand(state);
  if (findings && state.args.some((arg) => arg.startsWith("--json"))) {
    fs.writeSync(1, `${JSON.stringify({ findings: [...findings, ...findMoved(state)] })}\n`);
  }
  process.stderr.write(message);
  process.exitCode = status;
}

function reply(value, found) {
  if (value === "down") process.exit(28);
  if (value === "moved") return '{"message":"Moved"}\n301';
  return found ? `${JSON.stringify(found)}\n200` : '{"message":"Not Found"}\n404';
}

function answerRelease({ api, url, groups: [repository, tag] }) {
  const value = api.releases[`${repository} ${decodeURIComponent(tag)}`];
  const tries = fs
    .readFileSync(process.env.API_LOG, "utf8")
    .split("\n")
    .filter((line) => line === url).length;
  if (value?.failing >= tries) return '{"message":"Bad Gateway"}\n502';
  return reply(value, value && { tag_name: decodeURIComponent(tag), ...value });
}

function answerCompare({ api, groups }) {
  const [repository, base, head] = groups.map(decodeURIComponent);
  const value = api.compares[`${repository} ${base}...${head}`] ?? api.compares[repository];
  return reply(value, { status: value ?? "ahead" });
}

function answerReleaseBranches({ api, groups: [repository] }) {
  const names = Object.keys(api.branches[repository] ?? {});
  return reply(
    null,
    names.map((name) => ({ ref: `refs/heads/${name}` })),
  );
}

function answerBranch({ api, groups: [repository, name] }) {
  const known = api.branches[repository]?.[decodeURIComponent(name)];
  return reply(null, known !== undefined && { protected: known });
}

function answerActionFile({ api: { actionFiles }, groups: [repository, dir, name, commit] }) {
  const text =
    actionFiles[`${repository}/${decodeURIComponent(dir ?? "")}`] ??
    actionFiles[`${repository} ${commit}`] ??
    actionFiles[repository] ??
    "runs:\n  using: node24\n";
  const content = Buffer.from(text).toString("base64");
  return reply(null, name === "action.yml" && { content });
}

function answerRuns({ api, url, groups: [repository, commit] }) {
  const value = api.runs[`${repository} ${commit}`] ?? api.runs[repository] ?? [];
  if (value === "down") return reply(value);
  const page = Number(/[?&]page=(\d+)/u.exec(url)[1]);
  const pushedAt = (createdAt) => ({
    created_at: createdAt,
    event: "push",
    head_branch: "main",
    head_repository: { id: api.repositories[repository]?.id ?? 7 },
  });
  return reply(null, {
    total_count: value.length,
    workflow_runs: value
      .slice((page - 1) * 100, page * 100)
      .map((run) => (typeof run === "string" ? pushedAt(run) : run)),
  });
}

function answerRepository({ api, path }) {
  const value = api.repositories[path];
  return reply(value, { id: 7, owner: { id: 3 }, default_branch: "main", ...value });
}

const ROUTES = [
  [/^(.+?\/.+?)\/releases\/tags\/(.+)$/u, answerRelease],
  [/^(.+?\/.+?)\/compare\/(.+?)\.\.\.(.+?)\?per_page=1$/u, answerCompare],
  [/^(.+?\/.+?)\/git\/matching-refs\/heads\/releases\/$/u, answerReleaseBranches],
  [/^(.+?\/.+?)\/branches\/(.+)$/u, answerBranch],
  [/^(.+?\/.+?)\/contents\/(?:(.+)\/)?(action\.ya?ml)\?ref=([0-9a-f]{40})$/u, answerActionFile],
  [/^(.+?\/.+?)\/actions\/runs\?head_sha=([0-9a-f]{40})&/u, answerRuns],
  [/^/u, answerRepository],
];

function simulateGitHubApi() {
  const url = process.argv.at(-1);
  const isAsGiven = process.argv.includes("--path-as-is");
  fs.appendFileSync(
    process.env.API_LOG,
    `${url}\n${isAsGiven ? "" : "curl may normalize the path\n"}`,
  );
  const api = JSON.parse(process.env.GITHUB_API);
  const path = url.slice("https://api.github.com/repos/".length);
  const [pattern, answer] = ROUTES.find(([route]) => route.test(path));
  const [, ...groups] = pattern.exec(path);
  process.stdout.write(answer({ api, url, path, groups }));
}

module.exports = { renderLock, simulateGhActionsLock, simulateGitHubApi, writeProgram };
