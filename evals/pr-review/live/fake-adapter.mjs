import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeGithubOutputs } from "#automation-core/runtime";

const payload = JSON.parse(process.env.AUTOMATION_PAYLOAD_JSON);
const planFile = process.env.FAKE_ADAPTER_PLAN;
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const partitionKey = `${payload.stage}:${path.basename(payload.workingDir)}`;
const key = plan[partitionKey] ? partitionKey : payload.stage;
fs.appendFileSync(`${planFile}.calls`, `${JSON.stringify({ key, payload })}\n`);
const calls = fs
  .readFileSync(`${planFile}.calls`, "utf8")
  .trim()
  .split("\n")
  .filter((line) => JSON.parse(line).key === key).length;
const reply = plan[key][Math.min(calls, plan[key].length) - 1];

if (reply.crash) process.exit(1);
if (reply.hang) await new Promise((resolve) => setTimeout(resolve, 60_000));

const file = (name, text) => {
  const target = path.join(payload.outputDir, name);
  fs.writeFileSync(target, text);
  return target;
};
const failureClass = reply.failureClass ?? "";
writeGithubOutputs({
  "result-json": JSON.stringify({
    ok: failureClass === "",
    stopReason: reply.stopReason ?? "completed",
    usage: { inputTokens: 10, outputTokens: 5, contextWindowTokens: null },
  }),
  outcome: failureClass === "" ? "success" : "failure",
  "failure-class": failureClass,
  "turns-used": String(reply.turns ?? 2),
  "models-used": reply.models ?? "model-a",
  "transcript-file": file(
    "transcript.jsonl",
    [
      ...(reply.transcript ?? []).map((line) => JSON.stringify(line)),
      reply.cutOffLine ?? "",
    ].join("\n"),
  ),
  "structured-output-file": reply.output
    ? file("structured-output.json", JSON.stringify(reply.output, null, 2))
    : "",
});
