import { readMessages } from "./invoke.mjs";

const COMMAND_LENGTH = 300;

export function findLongestPause(transcriptPath) {
  const calls = new Map();
  let longest;
  let previous;
  for (const { at, content } of readMessages(transcriptPath)) {
    for (const block of content) {
      if (block.type === "tool_use") calls.set(block.id, block);
    }
    if (Number.isNaN(at)) continue;
    const seconds = Math.round((at - previous) / 1000);
    if (seconds > (longest?.seconds ?? 0)) {
      const answer = content.find(({ type }) => type === "tool_result");
      const call = calls.get(answer?.tool_use_id);
      const command = call?.input?.command?.slice(0, COMMAND_LENGTH);
      longest = { seconds, waitedFor: call?.name ?? "model", ...(command && { command }) };
    }
    previous = at;
  }
  return longest;
}
