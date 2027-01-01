import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";

const ADAPTER_CLI = path.join(BUNDLED_ROOT, ".github/actions/run-automation-core/cli.ts");
const LIMIT_CLASS_BY_STOP_REASON = Object.freeze({
  "rate-limited": "rate-limit",
  "budget-exhausted": "credit-stop",
});

function buildPayload(settings, partition, outputDir, env) {
  return {
    providerId: "anthropic",
    harness: "claude-code",
    credentialKind: "subscription",
    promptPath: settings.promptPath,
    standingInstructionsPath: env.AUTOMATION_INVOKE_STANDING_INSTRUCTIONS_PATH,
    standardsDir: env.AUTOMATION_INVOKE_STANDARDS_DIR,
    jsonSchemaPath: settings.schemaPath,
    workingDir: partition.workingDir,
    stage: settings.stage,
    model: settings.model,
    effort: settings.effort,
    maxTurns: settings.maxTurns,
    timeoutMs: settings.timeoutMs,
    permissionMode: settings.permissionMode ?? "dontAsk",
    tools: settings.tools,
    allowedTools: settings.allowedTools,
    disallowedTools: settings.disallowedTools,
    sandbox: true,
    sandboxMode: "bwrap",
    blockOutsideReads: true,
    trustedPromptsOnly: true,
    exportPatchOnSuccess: false,
    fallbackReady: false,
    outputDir,
  };
}

function withOwnTmp({ runnerTemp, outputDir, standardsDir }, command) {
  const ownTmp = path.join(runnerTemp, "tmp");
  fs.mkdirSync(ownTmp, { recursive: true });
  const hiddenByIt = [path.dirname(runnerTemp), outputDir, standardsDir].filter((dir) =>
    dir?.startsWith("/tmp/"),
  );
  return [
    ...["bwrap", "--die-with-parent", "--dev-bind", "/", "/", "--bind", ownTmp, "/tmp"],
    ...hiddenByIt.flatMap((dir) => ["--bind", dir, dir]),
    "--",
    ...command,
  ];
}

function runCli({ command: [program, ...args], env, logFile, signal }) {
  const log = fs.openSync(logFile, "w");
  return new Promise((resolve) => {
    const child = spawn(program, args, { env, stdio: ["ignore", log, log], detached: true });
    const killProcessGroup = () => process.kill(-child.pid, "SIGKILL");
    signal?.addEventListener("abort", killProcessGroup, { once: true });
    child.once("exit", (code) => {
      signal?.removeEventListener("abort", killProcessGroup);
      fs.closeSync(log);
      resolve(code);
    });
  });
}

function readOutputs(file) {
  const text = fs.readFileSync(file, "utf8");
  const entry =
    /^(?<name>[\w-]+)(?:<<(?<mark>EOF_\w+)\n(?<block>[\s\S]*?)\n\k<mark>|=(?<line>.*))$/gmu;
  return Object.fromEntries(
    [...text.matchAll(entry)].map(({ groups }) => [groups.name, groups.block ?? groups.line]),
  );
}

function failureClassOf(outputs, stopReason, structuredOutput) {
  if (outputs.outcome === "success") {
    return structuredOutput === undefined ? "review-unposted" : "";
  }
  const reported = outputs["failure-class"] || "other";
  return reported === "schema-invalid"
    ? (LIMIT_CLASS_BY_STOP_REASON[stopReason] ?? reported)
    : reported;
}

function readJson(file) {
  return file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

export async function invokeAdapter({
  settings,
  partition,
  outputDir,
  env,
  signal,
  cliPath = ADAPTER_CLI,
}) {
  fs.mkdirSync(outputDir, { recursive: true });
  const outputsFile = path.join(outputDir, "outputs.txt");
  fs.writeFileSync(outputsFile, "");
  const command = [process.execPath, cliPath];
  const { RUNNER_TEMP: runnerTemp, AUTOMATION_INVOKE_STANDARDS_DIR: standardsDir } =
    partition.env ?? {};
  const started = Date.now();
  const exitCode = signal?.aborted
    ? null
    : await runCli({
        command: runnerTemp
          ? withOwnTmp({ runnerTemp, outputDir, standardsDir }, command)
          : command,
        signal,
        logFile: path.join(outputDir, "adapter.log"),
        env: {
          ...env,
          GITHUB_OUTPUT: outputsFile,
          AUTOMATION_COMMAND: "invoke-agent-adapter",
          AUTOMATION_STAGE: settings.stage,
          AUTOMATION_PAYLOAD_JSON: JSON.stringify(
            buildPayload(settings, partition, outputDir, env),
          ),
        },
      });
  const endedAt = Date.now();
  const times = { startedAt: started, endedAt, durationMs: endedAt - started };
  const outputs = readOutputs(outputsFile);
  if (signal?.aborted || exitCode !== 0 || !outputs.outcome) {
    return {
      outcome: "failure",
      failureClass: signal?.aborted ? "stopped" : "adapter-crashed",
      stopReason: "",
      modelsUsed: [],
      usage: {},
      turnsUsed: 0,
      transcriptPath: "",
      ...times,
    };
  }
  const { usage = {}, stopReason = "" } = JSON.parse(outputs["result-json"]);
  const turnsUsed = Number(outputs["turns-used"]);
  const structuredOutput = readJson(outputs["structured-output-file"]);
  return {
    outcome: outputs.outcome,
    failureClass: failureClassOf(outputs, stopReason, structuredOutput),
    stopReason,
    modelsUsed: turnsUsed > 0 ? outputs["models-used"].split(",") : [],
    usage,
    turnsUsed,
    structuredOutput,
    transcriptPath: outputs["transcript-file"],
    ...times,
  };
}

const HARNESS_STORED_TOOL_RESULTS = /\/automation-harness-[^/]+\/home\/\.claude\/projects\//u;

function realPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function namedPaths({ name, input = {} }) {
  if (name === "StructuredOutput") return [];
  const named = [input.file_path, input.notebook_path, input.path];
  if (name === "Glob") {
    const prefix = input.pattern?.replace(/[*?[{].*$/su, "") ?? "";
    const base = /^[/~]/u.test(prefix) ? "" : (input.path ?? "");
    named.push(prefix && path.join(base, prefix));
  }
  return named.filter((value) => typeof value === "string" && value !== "");
}

function readMessage(line) {
  if (!line.startsWith("{")) return [];
  try {
    const { timestamp, message } = JSON.parse(line);
    const content = message?.content;
    return Array.isArray(content) ? [{ at: Date.parse(timestamp), content }] : [];
  } catch {
    return [];
  }
}

export function readMessages(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  return fs.readFileSync(transcriptPath, "utf8").split("\n").flatMap(readMessage);
}

const isIn = (root, target) => target === root || target.startsWith(`${root}/`);

function isOutside([root, ...others], named) {
  const target = named.startsWith("~") ? named : realPath(path.resolve(root, named));
  return (
    ![root, ...others].some((dir) => isIn(dir, target)) && !HARNESS_STORED_TOOL_RESULTS.test(target)
  );
}

export function readToolCalls(transcriptPath) {
  const calls = new Map();
  const blocks = readMessages(transcriptPath).flatMap(({ content }) => content);
  for (const block of blocks) {
    if (block.type === "tool_use") {
      calls.set(block.id, { name: block.name, input: block.input, succeeded: false });
    } else if (block.type === "tool_result" && calls.has(block.tool_use_id)) {
      calls.get(block.tool_use_id).succeeded = !block.is_error;
    }
  }
  return [...calls.values()];
}

export function findOutsideReads(transcriptPath, workingDir, otherReadableDirs = []) {
  const roots = [workingDir, ...otherReadableDirs].map(realPath);
  return readToolCalls(transcriptPath).flatMap((call) => {
    const outside = namedPaths(call).find((named) => isOutside(roots, named));
    return outside ? [{ tool: call.name, path: outside, succeeded: call.succeeded }] : [];
  });
}
