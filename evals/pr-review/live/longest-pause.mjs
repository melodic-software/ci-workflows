import { readMessages } from "./invoke.mjs";

const COMMAND_LENGTH = 300;

export function findLongestPause(transcriptPath, { startedAt, endedAt }) {
  const messages = readMessages(transcriptPath).filter(({ at }) => !Number.isNaN(at));
  if (messages.length === 0) return undefined;
  const openCalls = new Map();
  const pauses = [];
  let previous = startedAt;
  const addPause = (at, call, otherwise) => {
    const command = call?.input?.command?.slice(0, COMMAND_LENGTH);
    pauses.push({
      seconds: Math.round((at - previous) / 1000),
      waitedFor: call?.name ?? otherwise,
      ...(command && { command }),
    });
    previous = at;
  };
  for (const [index, { at, content }] of messages.entries()) {
    const answer = content.find(({ type }) => type === "tool_result");
    addPause(at, openCalls.get(answer?.tool_use_id), index === 0 ? "start" : "model");
    for (const block of content) {
      if (block.type === "tool_use") openCalls.set(block.id, block);
      if (block.type === "tool_result") openCalls.delete(block.tool_use_id);
    }
  }
  addPause(endedAt, [...openCalls.values()][0], "end");
  return pauses.sort((a, b) => b.seconds - a.seconds)[0];
}
