import process from "node:process";

export const pullRequestAnswer = (pullRequest) => ({ data: { repository: { pullRequest } } });

export const UNPROVEN_EXIT_ANSWERS = [
  ["it is queued again", pullRequestAnswer({ state: "OPEN", isInMergeQueue: true })],
  ["GitHub cannot be reached", new Error("HTTP 502")],
  [
    "the answer holds errors",
    {
      ...pullRequestAnswer({ state: "MERGED", isInMergeQueue: false }),
      errors: [{ message: "partial answer" }],
    },
  ],
  ["the answer holds no pull request", pullRequestAnswer(null)],
  ["the answer holds no queue state", pullRequestAnswer({ state: "OPEN" })],
  ["the answer holds an unknown state", pullRequestAnswer({ isInMergeQueue: false })],
];

export function runGate(t, main, env, gh) {
  const written = { stdout: [], stderr: [] };
  const mocks = Object.keys(written).map((stream) =>
    t.mock.method(process[stream], "write", (text) => written[stream].push(text)),
  );
  try {
    return { status: main(env, gh), ...written };
  } finally {
    for (const { mock } of mocks) mock.restore();
  }
}
