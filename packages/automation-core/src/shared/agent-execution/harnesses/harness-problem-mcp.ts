import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { HARNESS_PROBLEM_CATEGORIES } from "#shared/kernel/index.ts";
import outputSchema from "#shared/telemetry/harness-problems.schema.json" with { type: "json" };

import type { ResolvedMcpServerEntry } from "./mcp-config.ts";

const PROTOCOL_VERSION = "2024-11-05";
const MAX_ENTRIES = 10;
const MAX_TRANSPORT_SUMMARY = 2048;
const MAX_TRANSPORT_META = 256;
const VALID_CATEGORIES: ReadonlySet<string> = new Set(HARNESS_PROBLEM_CATEGORIES);

const HARNESS_PROBLEM_MCP_SERVER_NAME = "harness-problems";
const HARNESS_PROBLEM_MCP_TOOL_NAME = `mcp__${HARNESS_PROBLEM_MCP_SERVER_NAME}__report_harness_problem`;

const HARNESS_PROBLEM_MCP_SCRIPT = fileURLToPath(
  new URL("./harness-problem-mcp.ts", import.meta.url),
);

export function buildProblemReportingMcpConfig(params: {
  readonly enabled: boolean;
  readonly isSingleShotNoTools: boolean;
  readonly baseMcpEntries: readonly ResolvedMcpServerEntry[];
  readonly rootDir: string;
  readonly stage: string;
  readonly runId?: string | undefined;
}): {
  readonly mcpEntries: readonly ResolvedMcpServerEntry[];
  readonly extraAllowedTools: readonly string[];
  readonly harnessProblemsSinkPath?: string | undefined;
} {
  const attach =
    params.enabled &&
    !params.isSingleShotNoTools &&
    !params.baseMcpEntries.some((entry) => entry.name === HARNESS_PROBLEM_MCP_SERVER_NAME);
  if (!attach) {
    return { mcpEntries: params.baseMcpEntries, extraAllowedTools: Object.freeze([]) };
  }
  const sinkPath = path.join(params.rootDir, "harness-problems.jsonl");
  return {
    mcpEntries: Object.freeze([
      ...params.baseMcpEntries,
      Object.freeze({
        name: HARNESS_PROBLEM_MCP_SERVER_NAME,
        transport: "stdio" as const,
        command: process.execPath,
        args: Object.freeze([HARNESS_PROBLEM_MCP_SCRIPT]),
        env: Object.freeze({
          HARNESS_PROBLEMS_SINK_FILE: sinkPath,
          AUTOMATION_STAGE: params.stage,
          ...(params.runId ? { AUTOMATION_RUN_ID: params.runId } : {}),
        }),
      }),
    ]),
    extraAllowedTools: Object.freeze([HARNESS_PROBLEM_MCP_TOOL_NAME]),
    harnessProblemsSinkPath: sinkPath,
  };
}

const TOOL_DEFINITION = Object.freeze({
  name: "report_harness_problem",
  description:
    "Record a harness, tool, context, or environment problem mid-run so it survives timeouts or turn limits. Append-only; does not read or modify repository files.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["subject", "summary"],
    properties: {
      category: outputSchema.items.properties.category,
      subject: outputSchema.items.properties.subject,
      tool: {
        type: "string",
        minLength: 1,
        maxLength: MAX_TRANSPORT_META,
        description: "Optional tool or step that met the problem.",
      },
      silentFailure: {
        type: "boolean",
        description: "True when a tool or step degraded silently without failing the run.",
      },
      summary: {
        type: "string",
        minLength: 1,
        maxLength: MAX_TRANSPORT_SUMMARY,
        description: "Concise description of the harness or environment problem.",
      },
    },
  },
});

function stripControl(value: unknown): string {
  return String(value ?? "")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function buildMcpProblemEntry(
  args: unknown,
  runId: string,
  stage: string,
): Record<string, unknown> | null {
  const rec = asRecord(args);
  const { summary, tool, subject } = rec;
  if (typeof summary !== "string" || summary.length > MAX_TRANSPORT_SUMMARY || !summary.trim()) {
    return null;
  }
  const fitsTransport = (value: unknown) =>
    value === undefined || (typeof value === "string" && value.length <= MAX_TRANSPORT_META);
  if (!fitsTransport(tool) || !fitsTransport(subject)) return null;
  const rawCategory = stripControl(rec.category).toLowerCase();
  const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : "other";
  return {
    category,
    ...(tool ? { tool } : {}),
    ...(subject ? { subject } : {}),
    ...(typeof rec.silentFailure === "boolean" ? { silentFailure: rec.silentFailure } : {}),
    summary,
    ...(runId && runId.length <= MAX_TRANSPORT_META ? { runId } : {}),
    ...(stage && stage.length <= MAX_TRANSPORT_META ? { stage } : {}),
    recordedAt: new Date().toISOString(),
  };
}

function appendJsonlLineSafely(sinkFile: string, entry: Record<string, unknown>): string | null {
  let fd: number | undefined;
  try {
    fs.mkdirSync(path.dirname(sinkFile), { recursive: true, mode: 0o700 });
    const flags =
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(sinkFile, flags, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return "refusing non-regular sink path";
    }
    fs.writeSync(fd, `${JSON.stringify(entry)}\n`, undefined, "utf8");
    return null;
  } catch (err) {
    return `failed to record problem: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function buildToolCallResponse(
  id: unknown,
  params: Record<string, unknown>,
  appendEntry: (args: unknown) => { readonly ok: boolean; readonly message: string },
): Record<string, unknown> {
  if (params.name !== TOOL_DEFINITION.name) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `unknown tool: ${String(params.name)}` },
    };
  }
  const outcome = appendEntry(params.arguments);
  return {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: outcome.message }], isError: !outcome.ok },
  };
}

export function createHarnessProblemMcpHandler(config: {
  readonly sinkFile: string;
  readonly runId?: string | undefined;
  readonly stage?: string | undefined;
}): (msg: unknown) => Record<string, unknown> | null {
  let writtenCount = 0;
  const sinkFile = config.sinkFile.trim();
  const runId = config.runId ?? "";
  const stage = config.stage ?? "";

  function appendEntry(args: unknown): { readonly ok: boolean; readonly message: string } {
    if (sinkFile === "") {
      return { ok: false, message: "harness problem sink is not configured" };
    }
    if (writtenCount >= MAX_ENTRIES) {
      return { ok: false, message: `limit of ${MAX_ENTRIES} reported problems reached` };
    }
    const entry = buildMcpProblemEntry(args, runId, stage);
    if (entry === null) {
      return {
        ok: false,
        message:
          "Expected a non-empty summary, a subject and an optional tool within the advertised length limits",
      };
    }
    const writeErr = appendJsonlLineSafely(sinkFile, entry);
    if (writeErr !== null) {
      return { ok: false, message: writeErr };
    }
    writtenCount += 1;
    const ungrouped =
      String(entry.subject ?? "").trim() === ""
        ? " It names no subject, so it is not grouped with other reports: name the affected file, command, host or tool next time."
        : "";
    return {
      ok: true,
      message: `Recorded harness problem (${writtenCount}/${MAX_ENTRIES}).${ungrouped}`,
    };
  }

  return (raw: unknown): Record<string, unknown> | null => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const msg = raw as Record<string, unknown>;
    const { id, method } = msg;
    switch (method) {
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: HARNESS_PROBLEM_MCP_SERVER_NAME, version: "1.0.0" },
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: [TOOL_DEFINITION] } };
      case "tools/call":
        return buildToolCallResponse(id, asRecord(msg.params), appendEntry);
      default:
        return id === undefined
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `method not found: ${String(method)}` },
            };
    }
  };
}

function answerLine(
  handle: ReturnType<typeof createHarnessProblemMcpHandler>,
  line: string,
): Record<string, unknown> | null {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  return handle(message);
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(HARNESS_PROBLEM_MCP_SCRIPT)
) {
  const handle = createHarnessProblemMcpHandler({
    sinkFile: process.env.HARNESS_PROBLEMS_SINK_FILE ?? "",
    runId: process.env.AUTOMATION_RUN_ID,
    stage: process.env.AUTOMATION_STAGE,
  });
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    const response = answerLine(handle, trimmed);
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}
