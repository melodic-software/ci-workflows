"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MARKER_PREFIX = "key-credit-stop-";
const PROBE_PREFIX = "key-credit-probing-";
const MAX_WINDOW_HOURS = 168;
const DEFAULT_WINDOW_HOURS = 1;
const DEFAULT_PROBE_MINUTES = 15;
const MAX_STEP_HOURS = 24;
const MAX_PROBE_MINUTES = 1440;
const WORKFLOW_REF = /^[\w.-]+\/[\w.-]+\/\.github\/workflows\/([\w.-]+\.ya?ml)@/u;
const SECRET = /^[A-Z][A-Z0-9_]{0,99}$/u;
const RESET_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/u;

function recordBudget(response, runnerTemp) {
  if (!runnerTemp) return;
  const values = ["limit", "remaining", "used", "reset", "resource"].map((key) => {
    const value = String(response.headers?.get?.(`x-ratelimit-${key}`) ?? "");
    return (key === "resource" ? /^[a-z_]+$/u : /^\d+$/u).test(value) ? value : "na";
  });
  try {
    const dir = path.join(runnerTemp, "api-budget");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, "github-token"),
      `${response.status} ${values.join(" ")} repos/{repo}/actions/artifacts\n`,
    );
  } catch {}
}

const keyOf = (secret, workflow, keyJob) => secret || `${workflow}-${keyJob}`;

function markerName(key) {
  return `${MARKER_PREFIX}${key}`;
}

function probeName(key) {
  return `${PROBE_PREFIX}${key}`;
}

function markers(artifacts, name, sinceMs) {
  const found = [];
  for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
    const created = Date.parse(artifact?.created_at ?? "");
    const run = artifact?.workflow_run?.id;
    const repo = artifact?.workflow_run?.repository_id;
    if (
      artifact?.name !== name ||
      typeof artifact.expired !== "boolean" ||
      artifact.expired ||
      !Number.isFinite(created) ||
      created < sinceMs ||
      !Number.isSafeInteger(run) ||
      !Number.isSafeInteger(repo) ||
      // A fork's run holds no secret but can upload a marker of any name:
      // https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets
      artifact.workflow_run.head_repository_id !== repo
    ) {
      continue;
    }
    found.push({ created, run });
  }
  return found.sort((a, b) => a.created - b.created);
}

function newestMarker(artifacts, name, sinceMs) {
  return markers(artifacts, name, sinceMs).at(-1) ?? null;
}

function stepMs(baseMs, steps) {
  const cap = Math.max(MAX_STEP_HOURS * 3600 * 1000, baseMs);
  return Math.min(cap, baseMs * 2 ** Math.min(steps - 1, 30));
}

function backoff(stops, probes, baseMs, probeMs) {
  let steps = 0;
  let counted = Number.NEGATIVE_INFINITY;
  for (const [index, stop] of stops.entries()) {
    const previous = index > 0 ? stops[index - 1].created : Number.NEGATIVE_INFINITY;
    const worked = probes.some(
      (probe) => probe.created > previous && probe.created + probeMs < stop.created,
    );
    if (worked) steps = 0;
    if (steps === 0 || stop.created >= counted + stepMs(baseMs, steps)) {
      steps++;
      counted = stop.created;
    }
  }
  return { steps, windowMs: stepMs(baseMs, Math.max(steps, 1)) };
}

function parseReset(text) {
  const value = String(text ?? "").trim();
  const ms = RESET_AT.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function judgeMarkers(artifacts, name, sinceMs) {
  const newest = newestMarker(artifacts, name, sinceMs);
  return newest
    ? { skip: true, origin: String(newest.run) }
    : { skip: false, reason: "no credit-stop marker in the window" };
}

async function read(listArtifacts, name, what) {
  try {
    const artifacts = await listArtifacts(name);
    return Array.isArray(artifacts) ? { artifacts } : { reason: `the ${what} list was not a list` };
  } catch (error) {
    return { reason: `the ${what}s were not read (${error.message})` };
  }
}

async function decide({
  listArtifacts,
  name,
  sinceMs,
  probe = null,
  probeSinceMs = 0,
  nowMs = 0,
  resetMs = Number.NEGATIVE_INFINITY,
}) {
  const listed = await read(listArtifacts, name, "marker");
  if (!listed.artifacts) return { skip: false, reason: listed.reason };
  const after = resetMs + 1;
  const verdict = judgeMarkers(listed.artifacts, name, Math.max(sinceMs, after));
  if (verdict.skip) return verdict;
  const stops = markers(listed.artifacts, name, after);
  const stop = stops.at(-1);
  if (!stop) return verdict;
  let probes = { artifacts: [] };
  if (probe) {
    probes = await read(listArtifacts, probe, "probing marker");
    if (!probes.artifacts) return { skip: false, reason: probes.reason };
  }
  const { steps, windowMs } = backoff(
    stops,
    markers(probes.artifacts, probe, Number.NEGATIVE_INFINITY),
    nowMs - sinceMs,
    nowMs - probeSinceMs,
  );
  if (stop.created >= nowMs - windowMs) {
    return {
      skip: true,
      origin: String(stop.run),
      steps,
      hours: windowMs / 3600000,
    };
  }
  if (!probe) return verdict;
  const prior = newestMarker(probes.artifacts, probe, stop.created);
  if (!prior) {
    return {
      skip: false,
      reason: `the credit stop in run ${stop.run} is past the window; this run probes the key`,
      probe: true,
    };
  }
  if (prior.created >= probeSinceMs) {
    return {
      skip: true,
      origin: String(prior.run),
      probing: Math.max(0, Math.round((nowMs - prior.created) / 60000)),
    };
  }
  return {
    skip: false,
    reason: `run ${prior.run} probed the key after its credit stop with no new credit stop`,
  };
}

function readNumber(value, fallback) {
  const text = String(value ?? "").trim();
  return text === "" ? fallback : Number(text);
}

function readMarkerNames(env, keyJob, repository) {
  const workflow = (env.WORKFLOW_REF ?? "").match(WORKFLOW_REF)?.[1] ?? null;
  const secretText = String(env.KEY_SECRET ?? "").trim();
  const secret = SECRET.test(secretText) ? secretText : "";
  const valid =
    /^[a-z][a-z0-9-]{0,99}$/u.test(keyJob) &&
    /^[\w.-]+\/[\w.-]+$/u.test(repository) &&
    (secret !== "" || workflow !== null);
  const key = keyOf(secret, workflow, keyJob);
  return valid
    ? { valid, marker: markerName(key), probe: probeName(key) }
    : { valid, marker: "", probe: "" };
}

function readEnv(env) {
  const { KEY_JOB: keyJob = "", GITHUB_REPOSITORY: repository = "" } = env;
  const { GITHUB_TOKEN: token = "", RUNNER_TEMP: runnerTemp = "" } = env;
  const probeMinutes = readNumber(env.PROBE_MINUTES, DEFAULT_PROBE_MINUTES);
  return {
    keyJob,
    hours: readNumber(env.WINDOW_HOURS, DEFAULT_WINDOW_HOURS),
    probeMinutes: probeMinutes > 0 && probeMinutes <= MAX_PROBE_MINUTES ? probeMinutes : 0,
    repository,
    ...readMarkerNames(env, keyJob, repository),
    api: env.GITHUB_API_URL || "https://api.github.com",
    server: env.GITHUB_SERVER_URL || "https://github.com",
    token,
    runnerTemp,
    resetMs: parseReset(env.RESET_AT),
  };
}

// The API's name filter takes one exact name, so each marker is a call:
// https://docs.github.com/en/rest/actions/artifacts#list-artifacts-for-a-repository
async function listArtifacts({ api, repository, token, runnerTemp }, fetchImpl, name) {
  const response = await fetchImpl(
    `${api}/repos/${repository}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(15000),
    },
  );
  recordBudget(response, runnerTemp);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json())?.artifacts;
}

async function judge(config, fetchImpl, now) {
  if (!(config.hours > 0 && config.hours <= MAX_WINDOW_HOURS)) {
    return { skip: false, reason: "the window is off" };
  }
  if (!config.valid || config.token === "") {
    return { skip: false, reason: "the workflow, job or token is unreadable" };
  }
  const nowMs = now().getTime();
  return decide({
    name: config.marker,
    sinceMs: nowMs - config.hours * 3600 * 1000,
    probe: config.probeMinutes > 0 ? config.probe : null,
    probeSinceMs: nowMs - config.probeMinutes * 60 * 1000,
    nowMs,
    resetMs: config.resetMs,
    listArtifacts: (name) => listArtifacts(config, fetchImpl, name),
  });
}

function describe(config, verdict) {
  const { keyJob } = config;
  if (!verdict.skip) {
    return `check-key-credit: ${keyJob || "the key job"} runs the key: ${verdict.reason}`;
  }
  const origin = `run ${verdict.origin} (${config.server}/${config.repository}/actions/runs/${verdict.origin})`;
  const skips = `::notice title=check-key-credit::${keyJob} skips the key:`;
  if (verdict.probing !== undefined) {
    return `${skips} ${origin} is probing the key, ${verdict.probing} minutes ago, inside the ${config.probeMinutes}-minute probe window; the subscription job reviews`;
  }
  const steps = verdict.steps ? ` (credit stop ${verdict.steps} in a row)` : "";
  return `${skips} the key's credit stop in ${origin} is inside the ${verdict.hours ?? config.hours}-hour window${steps}; the subscription job reviews`;
}

async function main(env = process.env, fetchImpl = globalThis.fetch, now = () => new Date()) {
  const config = readEnv(env);
  const verdict = await judge(config, fetchImpl, now);
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `skip-key=${verdict.skip}\norigin-run=${verdict.skip ? verdict.origin : ""}\nmarker=${config.marker}\nprobing-marker=${verdict.probe ? config.probe : ""}\n`,
    );
  }
  return { verdict, lines: [describe(config, verdict)] };
}

if (require.main === module) {
  main()
    .then(({ lines }) => process.stdout.write(`${lines.join("\n")}\n`))
    .catch(() => {
      process.stdout.write("check-key-credit: the check failed; the key runs\n");
    });
}

module.exports = {
  DEFAULT_WINDOW_HOURS,
  backoff,
  decide,
  judgeMarkers,
  main,
  markerName,
  parseReset,
};
