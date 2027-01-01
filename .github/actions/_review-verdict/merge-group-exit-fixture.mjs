import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const pullRequestAnswer = (pullRequest) => ({ data: { repository: { pullRequest } } });

const NO_ANSWER = /did not say whether it is merged or queued/u;

export const UNPROVEN_EXIT_ANSWERS = [
  [
    "it is queued again",
    pullRequestAnswer({ state: "OPEN", isInMergeQueue: true }),
    /left the queue and was queued again/u,
  ],
  [
    "the answer holds errors",
    {
      ...pullRequestAnswer({ state: "MERGED", isInMergeQueue: false }),
      errors: [{ message: "partial answer" }],
    },
    /did not say whether it is merged or queued \(partial answer\)/u,
  ],
  ["the answer holds no pull request", pullRequestAnswer(null), NO_ANSWER],
  ["the answer holds no queue state", pullRequestAnswer({ state: "OPEN" }), NO_ANSWER],
  ["the answer holds an unknown state", pullRequestAnswer({ isInMergeQueue: false }), NO_ANSWER],
];

export const GATE_FAILURE =
  /^::error::.*could not be validated.* Fix: if #\d+ is still open and not in the merge queue, .* already merged or queued again, .* Not a fix: .*$/mu;

export async function runGate(t, main, env, gh) {
  const written = { stdout: [], stderr: [] };
  const mocks = Object.keys(written).map((stream) =>
    t.mock.method(process[stream], "write", (text) => written[stream].push(text)),
  );
  try {
    return { status: await main(env, gh), ...written };
  } finally {
    for (const { mock } of mocks) mock.restore();
  }
}

const GH_STUB = `#!/usr/bin/env node
const { queue, state, links, prNumber } = JSON.parse(process.env.GH_STUB_ANSWERS);
const query = process.argv.find((arg) => arg.startsWith("query=")) ?? "";
const asksState =
  query.includes(\`pullRequest(number: \${prNumber})\`) && /\\bstate\\s+isInMergeQueue\\b/.test(query);
const asksLinks =
  query.includes("closingIssuesReferences") && process.argv.includes(\`ids[]=PR_\${prNumber}\`);
const answer = query.includes("mergeQueue(branch:") ? queue : asksLinks ? links : asksState && state;
if (answer) {
  process.stdout.write(JSON.stringify(answer));
} else {
  process.stderr.write("gh: HTTP 502\\n");
  process.exitCode = 1;
}
`;

export function runGateScript(t, scriptUrl, env, answers) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "merge-group-exit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, "gh"), GH_STUB, { mode: 0o755 });
  return spawnSync(process.execPath, [fileURLToPath(scriptUrl)], {
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...env,
      PATH: `${directory}${path.delimiter}${process.env.PATH}`,
      GH_STUB_ANSWERS: JSON.stringify(answers),
    },
  });
}
